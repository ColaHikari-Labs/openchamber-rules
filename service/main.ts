// The extension service: one loopback HTTP server for the panel, for session
// events, and for the host's health check. Every mutation runs on one queue, so
// two panel clicks can never interleave a transaction with an injection.
import http from 'node:http';
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServiceHost, readSessionEventRequest, SESSION_EVENTS_PATH } from '@openchamber/sdk';
import { listAgents } from './agents.ts';
import * as store from './db.ts';
import { openDatabase, isUniqueViolation } from './db.ts';
import type { SqlDb } from './db.ts';
import { INSTRUCTIONS_BUDGET } from './compose.ts';
import { injectAll, injectProjects, type InstructionsHost } from './inject.ts';
import {
  getFileErrors,
  globalRulesDirectory,
  persistAllFiles,
  projectRulesDirectory,
  removeSetFile,
  syncFiles,
  type PersistScope,
} from './files.ts';
import {
  projectForDirectory,
  projectTargets,
  readBootstrap,
  previewProject,
  resolveCreatedSession,
  syncWorkspace,
  toApiRuleSet,
} from './model.ts';
import { AGENT_NAME_PATTERN, RULE_TYPES } from '../shared.ts';
import type { ApiBootstrap, ApiInjectReport } from '../shared.ts';

const EXTENSION_ID = 'rules';
const VERSION = '0.1.0';
const MAX_BODY_BYTES = 8 * 1024 * 1024;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const send = (res: http.ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
};

const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let size = 0;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reject(new HttpError(413, 'too_large', 'The request body is too large.'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'The body is not JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid', 'The body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
};

const requireString = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid', `${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) throw new HttpError(400, 'invalid', `${field} must not be empty.`);
  if (trimmed.length > max) throw new HttpError(400, 'invalid', `${field} is longer than ${max} characters.`);
  return trimmed;
};

const optionalString = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'invalid', `${field} must be a string.`);
  if (value.length > max) throw new HttpError(400, 'invalid', `${field} is longer than ${max} characters.`);
  return value;
};

const optionalBoolean = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new HttpError(400, 'invalid', `${field} must be a boolean.`);
  return value;
};

const optionalId = (value: unknown, field: string): string | null => {
  if (value === undefined || value === null || value === '') return null;
  return requireString(value, field, 200);
};

const requireStringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new HttpError(400, 'invalid', `${field} must be an array of ids.`);
  }
  return value as string[];
};

/** One agent name or a list of them; an empty list means every agent. */
const optionalAgentList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined || value === null) return undefined;
  const entries = Array.isArray(value) ? value : [value];
  const agents: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !AGENT_NAME_PATTERN.test(entry.trim())) {
      throw new HttpError(400, 'invalid', `${field} must match ${AGENT_NAME_PATTERN}.`);
    }
    const agent = entry.trim();
    if (!agents.includes(agent)) agents.push(agent);
  }
  return agents;
};

const requireProject = (db: SqlDb, projectId: string) => {
  const project = store.getProject(db, projectId);
  if (!project) throw new HttpError(404, 'not_found', 'No such project.');
  return project;
};

const requireSet = (db: SqlDb, ruleSetId: string) => {
  const set = store.getRuleSet(db, ruleSetId);
  if (!set) throw new HttpError(404, 'not_found', 'No such rule set.');
  return set;
};

const isCheckViolation = (error: unknown): boolean => (
  /CHECK constraint failed/i.test(error instanceof Error ? error.message : String(error))
);

const isForeignKeyViolation = (error: unknown): boolean => (
  /FOREIGN KEY constraint failed/i.test(error instanceof Error ? error.message : String(error))
);

const decode = (value: string): string => decodeURIComponent(value);

const main = async (): Promise<void> => {
  const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
  if (!Number.isInteger(port) || port <= 0 || !token) {
    console.error('The Rules service must be started by OpenChamber (port and token missing).');
    process.exit(1);
  }

  const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(os.tmpdir(), 'openchamber-rules');
  await mkdir(dataDir, { recursive: true });
  const db = openDatabase(path.join(dataDir, 'rules.db'));
  const host = createServiceHost({ env: process.env }) as InstructionsHost;

  try {
    const initial = await syncFiles(db);
    if (initial.changed) await injectAll(db, host, Date.now());
  } catch (error) {
    console.error('[rules] could not read the YAML files at startup:', error);
  }

  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T> | T): Promise<T> => {
    const run = queue.then(work);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const injectionFailures = (reports: ApiInjectReport[]): string[] => reports.flatMap((report) => report.directories
    .filter((directory) => directory.error)
    .map((directory) => `${directory.directory}: ${directory.error}`));

  /** A global set is read by every project, so a change to one affects them all. */
  const allProjectIds = (): string[] => store.listProjects(db).map((project) => project.id);

  /**
   * Writes the changed text and turns a refused write into an answer the panel
   * shows. The change itself is already committed, so the message says so and
   * leaves the stored hash behind for the next attempt.
   */
  const injectChecked = async (projectIds: string[], force = false): Promise<ApiInjectReport[]> => {
    const reports = await injectProjects(db, host, projectIds, Date.now(), { force });
    const failures = injectionFailures(reports);
    if (failures.length > 0) {
      throw new HttpError(502, 'inject_failed', `Saved, but the instruction text could not be written. ${failures.join(' | ')}`);
    }
    return reports;
  };

  const injectCheckedAll = (force = false): Promise<ApiInjectReport[]> => serial(async () => {
    const reports = await injectAll(db, host, Date.now(), { force });
    const failures = injectionFailures(reports);
    if (failures.length > 0) {
      throw new HttpError(502, 'inject_failed', `Saved, but the instruction text could not be written. ${failures.join(' | ')}`);
    }
    return reports;
  });

  const watchers = new Map<string, FSWatcher>();
  let fileWatchTimer: ReturnType<typeof setTimeout> | null = null;

  const syncFromFiles = (): void => {
    void serial(async () => {
      const changed = await syncFiles(db);
      if (changed.changed) await injectAll(db, host, Date.now());
    }).catch((error: unknown) => {
      console.error('[rules] file sync failed:', error);
    });
  };

  const scheduleFileSync = (): void => {
    if (fileWatchTimer) clearTimeout(fileWatchTimer);
    fileWatchTimer = setTimeout(() => {
      fileWatchTimer = null;
      syncFromFiles();
    }, 150);
    fileWatchTimer.unref();
  };

  /**
   * Watch the global rules directory and every known project's rules directory.
   * The rules live in the database, but the YAML files can be edited by an
   * agent at any time, so a file event applies the change without waiting for a
   * panel request. New project directories are picked up on the next workspace
   * sync or by the slower fallback poll.
   */
  const refreshFileWatchers = (): void => {
    try {
      mkdirSync(globalRulesDirectory(), { recursive: true });
    } catch (error) {
      console.error('[rules] could not create the global rules directory:', error);
    }
    const desired = new Set<string>([globalRulesDirectory()]);
    for (const project of store.listProjects(db)) {
      const directory = projectRulesDirectory(project.root_directory);
      if (existsSync(directory)) desired.add(directory);
    }
    // Recreate the set from scratch so a directory that was deleted and
    // recreated (or a watcher that stopped on an error) is watched again.
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
    for (const directory of desired) {
      try {
        const watcher = watch(directory, { persistent: false }, scheduleFileSync);
        watcher.on('error', (error) => {
          console.error(`[rules] file watch failed for ${directory}:`, error);
          watcher.close();
          watchers.delete(directory);
        });
        watchers.set(directory, watcher);
      } catch (error) {
        console.error(`[rules] could not watch ${directory}:`, error);
      }
    }
  };

  const bootstrap = (input: { projectId?: string | null; directory?: string | null }): ApiBootstrap => {
    const state = readBootstrap(db, input);
    return {
      extension: { id: EXTENSION_ID, version: VERSION },
      budget: INSTRUCTIONS_BUDGET,
      projects: state.projects,
      sets: state.sets,
      currentProjectId: state.currentProject?.id ?? null,
      currentProject: state.currentProject,
      preview: state.preview,
      fileErrors: getFileErrors(),
    };
  };

  const persistChecked = async (scope?: PersistScope): Promise<void> => {
    const errors = await persistAllFiles(db, scope);
    if (errors.length > 0) {
      throw new HttpError(
        500,
        'files_write_failed',
        `Saved in memory, but the YAML files could not be written. ${errors.map((error) => `${error.file}: ${error.message}`).join(' | ')}`,
      );
    }
  };

  const authorized = (req: http.IncomingMessage): boolean => {
    const header = req.headers.authorization ?? '';
    const expected = `Bearer ${token}`;
    if (header.length !== expected.length) return false;
    let mismatch = 0;
    for (let index = 0; index < expected.length; index += 1) {
      mismatch |= header.charCodeAt(index) ^ expected.charCodeAt(index);
    }
    return mismatch === 0;
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!authorized(req)) {
      send(res, 401, { error: { code: 'unauthorized', message: 'A bearer token is required.' } });
      return;
    }
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && pathname === '/health') {
      send(res, 200, { ok: true, extension: EXTENSION_ID, version: VERSION, time: Date.now() });
      return;
    }

    // The files are authoritative. Read them before any route sees the cache;
    // a change made by an agent applies even if the panel is never opened.
    await serial(async () => {
      const synced = await syncFiles(db);
      if (!synced.changed) return;
      const reports = await injectAll(db, host, Date.now());
      const failures = injectionFailures(reports);
      if (failures.length > 0) console.error('[rules] file change could not be injected:', failures.join(' | '));
    });

    if (method === 'POST' && pathname === SESSION_EVENTS_PATH) {
      const raw = await readBody(req);
      const request = readSessionEventRequest(raw);
      if (!request) {
        send(res, 400, { ok: false, error: 'Not a session event of wire version 1.' });
        return;
      }
      if (request.event.type !== 'session-created') {
        send(res, 200, { ok: true });
        return;
      }
      try {
        await serial(async () => {
          const resolution = await resolveCreatedSession(db, request.event.project.directory);
          if (resolution.action !== 'unknown' && resolution.action !== 'no-directory') {
            await injectChecked([resolution.projectId]);
          }
        });
        send(res, 200, { ok: true });
      } catch (error) {
        console.error('[rules] session-created failed:', error);
        send(res, 200, { ok: false, error: 'The Rules service could not record this session.' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/bootstrap') {
      const projectId = url.searchParams.get('projectId');
      const directory = url.searchParams.get('directory');
      send(res, 200, bootstrap({ projectId, directory }));
      return;
    }

    if (method === 'GET' && pathname === '/agents') {
      const projectId = url.searchParams.get('projectId');
      const directory = url.searchParams.get('directory');
      const project = projectId ? store.getProject(db, projectId) : directory ? projectForDirectory(db, directory) : null;
      // A set can be scoped before the panel knows a project, so a missing
      // project is not an error here: the built-ins and the global config stay.
      const agents = await listAgents(db, { rootDirectory: project?.root_directory ?? null });
      send(res, 200, { agents });
      return;
    }

    if (method === 'GET' && pathname === '/preview') {
      const projectId = url.searchParams.get('projectId');
      const directory = url.searchParams.get('directory');
      const project = projectId ? store.getProject(db, projectId) : directory ? projectForDirectory(db, directory) : null;
      if (!project) throw new HttpError(404, 'not_found', 'No project for that id or directory.');
      send(res, 200, { projectId: project.id, preview: previewProject(db, project.id) });
      return;
    }

    if (method === 'POST' && pathname === '/workspace') {
      const body = await readJson(req);
      if (!Array.isArray(body.projects)) throw new HttpError(400, 'invalid', 'projects must be an array.');
      if (body.projects.length > 500) throw new HttpError(400, 'invalid', 'Too many projects in one sync.');
      const projects = body.projects.map((entry, index) => {
        if (!entry || typeof entry !== 'object') throw new HttpError(400, 'invalid', `projects[${index}] must be an object.`);
        const project = entry as Record<string, unknown>;
        const id = requireString(project.id, `projects[${index}].id`, 200);
        const directory = requireString(project.directory, `projects[${index}].directory`, 4096);
        const name = optionalString(project.name, `projects[${index}].name`, 200);
        const worktrees = project.worktrees === undefined ? [] : project.worktrees;
        if (!Array.isArray(worktrees)) throw new HttpError(400, 'invalid', `projects[${index}].worktrees must be an array.`);
        const directories = worktrees.map((worktree, worktreeIndex) => {
          if (typeof worktree === 'string') return worktree;
          if (worktree && typeof worktree === 'object') {
            return requireString((worktree as Record<string, unknown>).directory, `projects[${index}].worktrees[${worktreeIndex}].directory`, 4096);
          }
          throw new HttpError(400, 'invalid', `projects[${index}].worktrees[${worktreeIndex}] must be a directory.`);
        });
        return { id, name, directory, worktrees: directories };
      });
      const reports = await serial(async () => {
        const synced = await syncWorkspace(db, projects);
        await syncFiles(db);
        const clearFailures: string[] = [];
        for (const directory of synced.pruned) {
          try {
            await host.setInstructions(directory, '');
          } catch (error) {
            clearFailures.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const written = await injectChecked(synced.projects);
        if (clearFailures.length > 0) {
          throw new HttpError(502, 'inject_failed', `Synced, but the text of removed directories could not be cleared. ${clearFailures.join(' | ')}`);
        }
        return written;
      });
      refreshFileWatchers();
      send(res, 200, { projects: projects.length, reports });
      return;
    }

    if (method === 'POST' && pathname === '/inject') {
      const body = await readJson(req);
      const projectId = optionalId(body.projectId, 'projectId');
      const force = body.force === true;
      if (projectId) requireProject(db, projectId);
      const reports = projectId
        ? await serial(() => injectChecked([projectId], force))
        : await injectCheckedAll(force);
      send(res, 200, { reports });
      return;
    }

    if (method === 'POST' && pathname === '/sets') {
      const body = await readJson(req);
      const name = requireString(body.name, 'name', 80);
      const description = optionalString(body.description, 'description', 2000) ?? '';
      const projectId = optionalId(body.projectId, 'projectId');
      const agent = optionalAgentList(body.agent, 'agent') ?? [];
      const set = await serial(async () => {
        if (projectId) requireProject(db, projectId);
        const created = db.transaction(() => store.createRuleSet(db, { name, description, agent, projectId }));
        await persistChecked({
          setIds: [created.id],
          projectIds: created.project_id ? [created.project_id] : [],
        });
        if (created.project_id) await injectChecked([created.project_id]);
        return created;
      });
      const project = set.project_id ? store.getProject(db, set.project_id) : null;
      send(res, 201, { set: toApiRuleSet(db, set, project?.name ?? null) });
      return;
    }

    if (method === 'GET' && pathname === '/sets') {
      const projectId = url.searchParams.get('projectId');
      const directory = url.searchParams.get('directory');
      const project = projectId ? store.getProject(db, projectId) : directory ? projectForDirectory(db, directory) : null;
      if ((projectId || directory) && !project) throw new HttpError(404, 'not_found', 'No project for that id or directory.');
      const sets = store.listRuleSets(db)
        .filter((set) => set.project_id === null || set.project_id === project?.id)
        .map((set) => toApiRuleSet(db, set, set.project_id ? project?.name ?? null : null));
      send(res, 200, { sets });
      return;
    }

    let setMatch = pathname.match(/^\/sets\/([^/]+)\/rules$/);
    if (method === 'GET' && setMatch) {
      const id = decode(setMatch[1]);
      const set = requireSet(db, id);
      const project = set.project_id ? store.getProject(db, set.project_id) : null;
      send(res, 200, { set: toApiRuleSet(db, set, project?.name ?? null) });
      return;
    }

    setMatch = pathname.match(/^\/sets\/([^/]+)$/);
    if (method === 'GET' && setMatch) {
      const id = decode(setMatch[1]);
      const set = requireSet(db, id);
      const project = set.project_id ? store.getProject(db, set.project_id) : null;
      send(res, 200, { set: toApiRuleSet(db, set, project?.name ?? null) });
      return;
    }

    let match = pathname.match(/^\/sets\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const body = await readJson(req);
      const id = decode(match[1]);
      const name = optionalString(body.name, 'name', 80);
      const description = optionalString(body.description, 'description', 2000);
      const agent = optionalAgentList(body.agent, 'agent');
      if (name !== undefined && !name.trim()) throw new HttpError(400, 'invalid', 'name must not be empty.');
      const set = await serial(async () => {
        requireSet(db, id);
        const affected = allProjectIds();
        const updated = db.transaction(() => store.updateRuleSet(db, id, {
          name: name === undefined ? undefined : name.trim(),
          description,
          agent,
        }));
        await persistChecked({ setIds: [id], projectIds: affected });
        await injectChecked(affected);
        return updated;
      });
      const project = set?.project_id ? store.getProject(db, set.project_id) : null;
      send(res, 200, { set: set ? toApiRuleSet(db, set, project?.name ?? null) : null });
      return;
    }

    if (method === 'DELETE' && match) {
      const id = decode(match[1]);
      const affected = await serial(async () => {
        const set = requireSet(db, id);
        const projects = allProjectIds();
        db.transaction(() => store.deleteRuleSet(db, id));
        await removeSetFile(db, id, set.project_id);
        await persistChecked({ setIds: [id], projectIds: projects });
        await injectChecked(projects);
        return projects;
      });
      send(res, 200, { removed: true, projects: affected });
      return;
    }

    match = pathname.match(/^\/sets\/([^/]+)\/rules$/);
    if (method === 'POST' && match) {
      const body = await readJson(req);
      const id = decode(match[1]);
      const type = body.type;
      if (!store.isRuleType(type)) throw new HttpError(400, 'invalid', `type must be one of ${RULE_TYPES.join(', ')}.`);
      const text = requireString(body.text, 'text', 20_000);
      const enabled = optionalBoolean(body.enabled, 'enabled') ?? true;
      const rule = await serial(async () => {
        requireSet(db, id);
        const created = db.transaction(() => store.createRule(db, { ruleSetId: id, type, text, enabled }));
        const affected = allProjectIds();
        await persistChecked({ setIds: [id], projectIds: affected });
        await injectChecked(affected);
        return created;
      });
      send(res, 201, {
        rule: {
          id: rule.id,
          ruleSetId: rule.rule_set_id,
          type: rule.type,
          text: rule.text,
          position: rule.position,
          enabled: rule.enabled === 1,
        },
      });
      return;
    }

    match = pathname.match(/^\/sets\/([^/]+)\/order$/);
    if (method === 'PUT' && match) {
      const body = await readJson(req);
      const id = decode(match[1]);
      const ruleIds = requireStringArray(body.ruleIds, 'ruleIds');
      await serial(async () => {
        requireSet(db, id);
        try {
          db.transaction(() => store.reorderRules(db, id, ruleIds));
        } catch (error) {
          throw new HttpError(400, 'invalid', error instanceof Error ? error.message : 'The order is invalid.');
        }
        const affected = allProjectIds();
        await persistChecked({ setIds: [id], projectIds: affected });
        await injectChecked(affected);
      });
      send(res, 200, { ok: true });
      return;
    }

    match = pathname.match(/^\/rules\/([^/]+)$/);
    if (method === 'GET' && match) {
      const id = decode(match[1]);
      const rule = store.getRule(db, id);
      if (!rule) throw new HttpError(404, 'not_found', 'No such rule.');
      send(res, 200, {
        rule: {
          id: rule.id,
          ruleSetId: rule.rule_set_id,
          type: rule.type,
          text: rule.text,
          position: rule.position,
          enabled: rule.enabled === 1,
        },
      });
      return;
    }

    if (method === 'PATCH' && match) {
      const body = await readJson(req);
      const id = decode(match[1]);
      const type = body.type === undefined ? undefined : body.type;
      if (type !== undefined && !store.isRuleType(type)) {
        throw new HttpError(400, 'invalid', `type must be one of ${RULE_TYPES.join(', ')}.`);
      }
      const text = optionalString(body.text, 'text', 20_000);
      if (text !== undefined && !text.trim()) throw new HttpError(400, 'invalid', 'text must not be empty.');
      const enabled = optionalBoolean(body.enabled, 'enabled');
      const rule = await serial(async () => {
        const current = store.getRule(db, id);
        if (!current) throw new HttpError(404, 'not_found', 'No such rule.');
        const affected = allProjectIds();
        const updated = db.transaction(() => store.updateRule(db, id, {
          type,
          text: text === undefined ? undefined : text.trim(),
          enabled,
        }));
        await persistChecked({ setIds: [current.rule_set_id], projectIds: affected });
        await injectChecked(affected);
        return updated;
      });
      send(res, 200, {
        rule: rule ? {
          id: rule.id,
          ruleSetId: rule.rule_set_id,
          type: rule.type,
          text: rule.text,
          position: rule.position,
          enabled: rule.enabled === 1,
        } : null,
      });
      return;
    }

    if (method === 'DELETE' && match) {
      const id = decode(match[1]);
      await serial(async () => {
        const current = store.getRule(db, id);
        if (!current) throw new HttpError(404, 'not_found', 'No such rule.');
        const affected = allProjectIds();
        db.transaction(() => store.deleteRule(db, id));
        await persistChecked({ setIds: [current.rule_set_id], projectIds: affected });
        await injectChecked(affected);
      });
      send(res, 200, { removed: true });
      return;
    }

    if (method === 'PUT' && pathname === '/private-sets/order') {
      const body = await readJson(req);
      const projectId = requireString(body.projectId, 'projectId', 200);
      const ruleSetIds = requireStringArray(body.ruleSetIds, 'ruleSetIds');
      await serial(async () => {
        requireProject(db, projectId);
        try {
          db.transaction(() => store.reorderProjectRuleSets(db, projectId, ruleSetIds));
        } catch (error) {
          throw new HttpError(400, 'invalid', error instanceof Error ? error.message : 'The order is invalid.');
        }
        await persistChecked({ projectIds: [projectId], setIds: ruleSetIds });
        await injectChecked([projectId]);
      });
      send(res, 200, { ok: true });
      return;
    }

    throw new HttpError(404, 'not_found', `No route for ${method} ${pathname}.`);
  };

  const server = http.createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        send(res, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (isUniqueViolation(error)) {
        send(res, 409, { error: { code: 'duplicate', message: 'A private rule set already exists for this project.' } });
        return;
      }
      if (isCheckViolation(error)) {
        send(res, 400, { error: { code: 'invalid', message: 'A value violates the data model.' } });
        return;
      }
      if (isForeignKeyViolation(error)) {
        send(res, 409, { error: { code: 'missing_reference', message: 'Something this change refers to no longer exists.' } });
        return;
      }
      console.error('[rules] request failed:', error);
      send(res, 500, { error: { code: 'service_error', message: 'The Rules service failed to handle this request.' } });
    });
  });

  let filePoll: ReturnType<typeof setInterval> | null = null;
  server.listen(port, '127.0.0.1', () => {
    console.log(`[rules] listening on 127.0.0.1:${port}`);
    // File events are handled immediately. This slower loop is only a safety
    // net for a directory that was created after startup, and it does not keep
    // the process alive by itself.
    refreshFileWatchers();
    filePoll = setInterval(() => {
      refreshFileWatchers();
      syncFromFiles();
    }, 30_000);
    filePoll.unref();
  });

  const stop = () => {
    if (filePoll) clearInterval(filePoll);
    if (fileWatchTimer) clearTimeout(fileWatchTimer);
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
    server.close(() => {
      try {
        db.close();
      } catch {
        // The host is stopping us; a failed close changes nothing.
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
};

main().catch((error) => {
  console.error('[rules] the service could not start:', error);
  process.exit(1);
});
