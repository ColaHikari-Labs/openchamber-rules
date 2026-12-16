// Rules live in one YAML file per set:
//
//   ~/.openchamber/rules/<set-id>.yaml
//   <project>/.openchamber/rules/<private-set-id>.yaml
//
// The database is a cache of the rules themselves. Every request reads the
// files, every panel change writes them back, and an agent can edit them
// without the panel.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDocument, stringify } from 'yaml';
import type { SqlDb } from './db.ts';
import { getProject, listProjects, listProjectRuleSets, listRuleSets, listRules } from './db.ts';
import {
  AGENT_NAME_PATTERN,
  RULE_TYPES,
  agentColumn,
  agentList,
  isRuleType,
  privateSetFileId,
  privateSetId,
  type RuleType,
} from '../shared.ts';
import type { ApiFileError } from '../shared.ts';

const FORMAT_VERSION = 1;
const SET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_RULES = 500;
const MAX_SETS = 200;
const YAML_EXTENSION = /\.ya?ml$/i;

export const globalRulesBase = (): string => (
  process.env.OPENCHAMBER_RULES_GLOBAL_DIR
  || path.join(os.homedir(), '.openchamber')
);

export const globalRulesDirectory = (): string => path.join(globalRulesBase(), 'rules');

export const globalSetFile = (setId: string): string => path.join(globalRulesDirectory(), `${setId}.yaml`);

export const projectRulesDirectory = (projectRoot: string): string => (
  path.join(projectRoot, '.openchamber', 'rules')
);

export const projectSetFile = (projectRoot: string, fileId: string): string => (
  path.join(projectRulesDirectory(projectRoot), `${fileId}.yaml`)
);

type FileRule = {
  type: RuleType;
  text: string;
  /** Empty when the rule inherits the set's agent scope. */
  agent: string[];
  enabled: boolean;
};

type FileSet = {
  id: string;
  name: string;
  description: string;
  /** Empty when the whole set reaches every agent. */
  agent: string[];
  rules: FileRule[];
};

type LocalSet = {
  id: string;
  name: string;
  description: string;
  /** Empty when the whole set reaches every agent. */
  agent: string[];
  rules: FileRule[];
};

type ProjectFile = {
  privateSets: LocalSet[];
};

type Parsed<T> = { value: T | null; errors: ApiFileError[] };

type SourceFile = {
  kind: 'global' | 'project-set';
  file: string;
  text: string | null;
  projectId?: string;
};

const errorAt = (file: string, where: string, message: string): ApiFileError => ({
  file,
  message: where ? `${where}: ${message}` : message,
});

const fail = (file: string, error: unknown): ApiFileError => ({
  file,
  message: error instanceof Error ? error.message : String(error),
});

const isObject = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const checkKeys = (
  value: Record<string, unknown>,
  allowed: string[],
  file: string,
  where: string,
  errors: ApiFileError[],
): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(errorAt(file, where, `unknown field "${key}"`));
  }
};

const readText = async (file: string): Promise<string | null> => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw error;
  }
};

const parseYaml = (text: string | null, file: string): { value: unknown; errors: ApiFileError[] } => {
  if (text === null || !text.trim()) return { value: null, errors: [] };
  const doc = parseDocument(text, { prettyErrors: false });
  if (doc.errors.length > 0) {
    return {
      value: null,
      errors: doc.errors.map((error) => {
        const line = error.linePos?.[0]?.line;
        return errorAt(file, line ? `line ${line}` : '', error.message.replace(/\n+/g, ' '));
      }),
    };
  }
  return { value: doc.toJS(), errors: [] };
};

const nameField = (
  value: unknown,
  file: string,
  where: string,
  fallback: string,
  errors: ApiFileError[],
): string => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(errorAt(file, where, 'must be a non-empty string'));
    return fallback;
  }
  const name = value.trim();
  if (name.length > 80) {
    errors.push(errorAt(file, where, 'must be at most 80 characters'));
    return fallback;
  }
  return name;
};

const descriptionField = (
  value: unknown,
  file: string,
  where: string,
  errors: ApiFileError[],
): string => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    errors.push(errorAt(file, where, 'must be a string'));
    return '';
  }
  if (value.length > 2000) {
    errors.push(errorAt(file, where, 'must be at most 2,000 characters'));
    return '';
  }
  return value;
};

const versionField = (value: unknown, file: string, errors: ApiFileError[]): void => {
  if (value !== undefined && value !== FORMAT_VERSION) {
    errors.push(errorAt(file, 'version', `must be ${FORMAT_VERSION}`));
  }
};

const humanize = (id: string): string => id.replace(/[-_]+/g, ' ').trim() || id;

const AGENT_LIST_HELP = 'agent must be a name or a list of names matching [A-Za-z0-9][A-Za-z0-9_.-]{0,63}';

/** One name or a list of them, deduplicated in author order. An empty list means every agent. */
const agentField = (value: unknown, file: string, where: string, errors: ApiFileError[]): string[] | null => {
  if (value === undefined || value === null) return [];
  const entries = Array.isArray(value) ? value : [value];
  const agents: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !AGENT_NAME_PATTERN.test(entry.trim())) {
      errors.push(errorAt(file, where, AGENT_LIST_HELP));
      return null;
    }
    const agent = entry.trim();
    if (!agents.includes(agent)) agents.push(agent);
  }
  return agents;
};

const RULE_KEYS = ['type', 'text', 'enabled', 'agent'];

const parseRules = (value: unknown, file: string, where: string, errors: ApiFileError[]): FileRule[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(errorAt(file, where, 'must be a list of rules'));
    return [];
  }
  if (value.length > MAX_RULES) errors.push(errorAt(file, where, `has more than ${MAX_RULES} rules`));
  const rules: FileRule[] = [];
  value.forEach((entry, index) => {
    const at = `${where}[${index}]`;
    if (!isObject(entry)) {
      errors.push(errorAt(file, at, 'must be an object'));
      return;
    }
    // A rule may narrow or widen its set: `agent` here overrides the set's
    // scope for this one rule, and an empty value inherits the set.
    checkKeys(entry, RULE_KEYS, file, at, errors);
    if (!isRuleType(entry.type)) {
      errors.push(errorAt(file, at, `type must be one of ${RULE_TYPES.join(', ')}`));
      return;
    }
    if (typeof entry.text !== 'string' || !entry.text.trim()) {
      errors.push(errorAt(file, at, 'text must be a non-empty string'));
      return;
    }
    const text = entry.text.trim();
    if (text.length > 20_000) {
      errors.push(errorAt(file, at, 'text must be at most 20,000 characters'));
      return;
    }
    const agent = agentField(entry.agent, file, at, errors);
    if (agent === null) return;
    let enabled = true;
    if (entry.enabled !== undefined) {
      if (typeof entry.enabled !== 'boolean') {
        errors.push(errorAt(file, at, 'enabled must be true or false'));
        return;
      }
      enabled = entry.enabled;
    }
    rules.push({ type: entry.type, text, agent, enabled });
  });
  return rules;
};

const parseGlobalSet = (text: string | null, file: string, id: string): Parsed<FileSet> => {
  const errors: ApiFileError[] = [];
  const parsed = parseYaml(text, file);
  errors.push(...parsed.errors);
  if (errors.length > 0) return { value: null, errors };
  if (parsed.value === null) {
    return { value: null, errors: [errorAt(file, '', 'the set file is empty')] };
  }
  if (!isObject(parsed.value)) {
    return { value: null, errors: [errorAt(file, '', 'the file must be an object with a name and rules')] };
  }
  checkKeys(parsed.value, ['version', 'id', 'name', 'description', 'agent', 'rules'], file, '', errors);
  versionField(parsed.value.version, file, errors);
  if (parsed.value.id !== undefined && parsed.value.id !== id) {
    errors.push(errorAt(file, 'id', `must match the file name "${id}"`));
  }
  const name = nameField(parsed.value.name, file, 'name', humanize(id), errors);
  const description = descriptionField(parsed.value.description, file, 'description', errors);
  const agent = agentField(parsed.value.agent, file, 'agent', errors);
  const rules = parseRules(parsed.value.rules, file, 'rules', errors);
  if (errors.length > 0 || agent === null) return { value: null, errors };
  return { value: { id, name, description, agent, rules }, errors };
};

const parseProjectSet = (text: string | null, file: string, projectId: string, fileId: string): Parsed<LocalSet> => {
  const errors: ApiFileError[] = [];
  const parsed = parseYaml(text, file);
  errors.push(...parsed.errors);
  if (errors.length > 0) return { value: null, errors };
  if (parsed.value === null) {
    return { value: null, errors: [errorAt(file, '', 'the local set file is empty')] };
  }
  if (!isObject(parsed.value)) {
    return { value: null, errors: [errorAt(file, '', 'the file must be a local rule set')] };
  }
  checkKeys(parsed.value, ['version', 'name', 'description', 'agent', 'rules'], file, '', errors);
  versionField(parsed.value.version, file, errors);
  const name = nameField(parsed.value.name, file, 'name', humanize(fileId), errors);
  const description = descriptionField(parsed.value.description, file, 'description', errors);
  const agent = agentField(parsed.value.agent, file, 'agent', errors);
  const rules = parseRules(parsed.value.rules, file, 'rules', errors);
  if (errors.length > 0 || agent === null) return { value: null, errors };
  return { value: { id: privateSetId(projectId, fileId), name, description, agent, rules }, errors };
};

const yamlPaths = async (directory: string): Promise<string[]> => {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && YAML_EXTENSION.test(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => path.join(directory, entry.name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
};

const sourcesFor = async (db: SqlDb): Promise<SourceFile[]> => {
  const sources: SourceFile[] = [];
  for (const file of await yamlPaths(globalRulesDirectory())) {
    sources.push({ kind: 'global', file, text: await readText(file) });
  }
  for (const project of listProjects(db)) {
    for (const file of await yamlPaths(projectRulesDirectory(project.root_directory))) {
      sources.push({
        kind: 'project-set',
        file,
        text: await readText(file),
        projectId: project.id,
      });
    }
  }
  return sources;
};

const signatureOf = (files: SourceFile[]): string => {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.kind);
    hash.update(file.file);
    hash.update('\u0000');
    hash.update(file.text ?? '\u0001');
    hash.update('\u0000');
  }
  return hash.digest('hex');
};

let lastSignature: string | null = null;
let lastSyncErrors: ApiFileError[] = [];
let lastPersistErrors: ApiFileError[] = [];

export const getFileErrors = (): ApiFileError[] => [...lastSyncErrors, ...lastPersistErrors];

/**
 * Replace the cached sets and rules with what the files say. The replacement is
 * one transaction, so an invalid file leaves the previous cache untouched and
 * the panel can still show (and repair) it.
 */
export const syncFiles = async (db: SqlDb, now = Date.now()): Promise<{ changed: boolean; errors: ApiFileError[] }> => {
  let sources: SourceFile[];
  try {
    sources = await sourcesFor(db);
  } catch (error) {
    lastSyncErrors = [fail(globalRulesDirectory(), error)];
    return { changed: false, errors: lastSyncErrors };
  }
  const signature = signatureOf(sources);
  if (sources.length === 0 && listRuleSets(db).length > 0) {
    // A missing directory must not silently erase every rule. The panel can
    // still show and delete the cached sets, and creating a file replaces it.
    lastSignature = signature;
    lastSyncErrors = [{
      file: globalRulesDirectory(),
      message: 'No rule files found; keeping the last loaded rules. Add a YAML file or recreate the sets in the panel.',
    }];
    return { changed: false, errors: lastSyncErrors };
  }
  if (signature === lastSignature) return { changed: false, errors: lastSyncErrors };

  const errors: ApiFileError[] = [];
  const globals: FileSet[] = [];
  const globalIds = new Set<string>();
  for (const source of sources.filter((item) => item.kind === 'global')) {
    if (path.extname(source.file).toLowerCase() !== '.yaml') {
      errors.push(errorAt(source.file, '', 'use a .yaml file name'));
      continue;
    }
    const id = path.basename(source.file, path.extname(source.file));
    if (!SET_ID_PATTERN.test(id)) {
      errors.push(errorAt(source.file, '', 'file name must be 1-64 letters, digits, "-" or "_"'));
      continue;
    }
    if (globalIds.has(id)) {
      errors.push(errorAt(source.file, '', `set id "${id}" is used by two files`));
      continue;
    }
    globalIds.add(id);
    const parsed = parseGlobalSet(source.text, source.file, id);
    errors.push(...parsed.errors);
    if (parsed.value) globals.push(parsed.value);
  }
  if (globals.length > MAX_SETS) errors.push(errorAt(globalRulesDirectory(), '', `has more than ${MAX_SETS} sets`));

  const projects = listProjects(db);
  const projectFiles = new Map<string, ProjectFile>();
  // A cached set from a missing project root can carry the same file name as a
  // file another project now owns (for example after moving rules to a
  // different project). Files on disk win.
  const livePrivateFileIds = new Set(
    sources
      .filter((source) => source.kind === 'project-set')
      .map((source) => path.basename(source.file, path.extname(source.file))),
  );
  for (const project of projects) {
    const own = sources.filter((source) => source.projectId === project.id);
    for (const source of own) {
      if (path.extname(source.file).toLowerCase() !== '.yaml') {
        errors.push(errorAt(source.file, '', 'use a .yaml file name'));
      }
    }
    const rootExists = await directoryExists(project.root_directory);
    if (!rootExists) {
      // An unmounted volume or a moved checkout must not block the rest of the
      // library. Keep this project's cached rules in the rebuild; they are
      // written back when the directory is available again.
      const cached = listProjectRuleSets(db, project.id)
        .filter((set) => !livePrivateFileIds.has(privateSetFileId(set.id) ?? ''))
        .map((set) => ({
          id: set.id,
          name: set.name,
          description: set.description,
          agent: agentList(set.agent),
          rules: listRules(db, set.id).map((rule) => ({
            type: rule.type,
            text: rule.text,
            agent: agentList(rule.agent),
            enabled: rule.enabled === 1,
          })),
        }));
      projectFiles.set(project.id, { privateSets: cached });
      continue;
    }
    const setSources = own.filter((source) => source.kind === 'project-set');
    const privateSets: LocalSet[] = [];
    const fileIds = new Set<string>();
    for (const source of setSources) {
      if (path.extname(source.file).toLowerCase() !== '.yaml') continue;
      const fileId = path.basename(source.file, path.extname(source.file));
      if (!SET_ID_PATTERN.test(fileId)) {
        errors.push(errorAt(source.file, '', 'file name must be 1-64 letters, digits, "-" or "_"'));
        continue;
      }
      if (fileIds.has(fileId)) {
        errors.push(errorAt(source.file, '', `set id "${fileId}" is used by two files`));
        continue;
      }
      fileIds.add(fileId);
      const parsed = parseProjectSet(source.text, source.file, project.id, fileId);
      errors.push(...parsed.errors);
      if (parsed.value) privateSets.push(parsed.value);
    }
    projectFiles.set(project.id, { privateSets });
  }

  if (errors.length > 0) {
    lastSignature = signature;
    lastSyncErrors = errors;
    return { changed: false, errors };
  }

  // Keep the id of a rule whose content did not change. Positional ids would
  // let a panel edit or toggle hit a different rule after an external insert
  // or reorder. Changed rules get a fresh id instead.
  const oldRules = new Map<string, Array<{ id: string; type: string; text: string; agent: string | null; enabled: number }>>();
  const oldPositions = new Map<string, number>();
  for (const set of listRuleSets(db)) {
    oldRules.set(set.id, listRules(db, set.id));
    oldPositions.set(set.id, set.position);
  }
  const usedOldIds = new Set<string>();

  try {
    db.transaction(() => {
      db.exec('DELETE FROM rules');
      db.exec('DELETE FROM rule_sets');
      const insertSet = (set: FileSet, projectId: string | null, position: number): void => {
        db.run(
          `INSERT INTO rule_sets (id, name, description, agent, project_id, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [set.id, set.name, set.description, agentColumn(set.agent), projectId, position, now, now],
        );
        const existing = (oldRules.get(set.id) ?? []).filter((rule) => !usedOldIds.has(rule.id));
        set.rules.forEach((rule, position) => {
          const same = existing.find((old) => (
            old.type === rule.type
            && old.text === rule.text
            && old.agent === agentColumn(rule.agent)
            && old.enabled === (rule.enabled ? 1 : 0)
            && !usedOldIds.has(old.id)
          ));
          const ruleId = same?.id ?? `r_${randomUUID()}`;
          usedOldIds.add(ruleId);
          db.run(
            `INSERT INTO rules (id, rule_set_id, type, text, agent, position, enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              ruleId,
              set.id,
              rule.type,
              rule.text,
              agentColumn(rule.agent),
              position,
              rule.enabled ? 1 : 0,
              now,
              now,
            ],
          );
        });
      };
      for (const set of globals) insertSet(set, null, 0);
      for (const project of projects) {
        const projectFile = projectFiles.get(project.id)!;
        let next = Math.max(-1, ...projectFile.privateSets.map((set) => oldPositions.get(set.id) ?? -1)) + 1;
        for (const set of projectFile.privateSets) {
          insertSet(set, project.id, oldPositions.get(set.id) ?? next++);
        }
      }
    });
  } catch (error) {
    lastSyncErrors = [fail(globalRulesDirectory(), error)];
    lastSignature = null;
    return { changed: false, errors: lastSyncErrors };
  }
  lastSyncErrors = [];
  lastSignature = signature;
  return { changed: true, errors: [] };
};

const yamlText = (value: unknown): string => stringify(value, { lineWidth: 0, blockQuote: 'literal' });

const writeYaml = async (file: string, value: unknown, mode?: number): Promise<void> => {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temporary, yamlText(value), { encoding: 'utf8', mode });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
};

const directoryExists = async (directory: string): Promise<boolean> => {
  const stat = await fs.stat(directory).catch(() => null);
  return Boolean(stat?.isDirectory());
};

// One agent is a scalar, several are a list, and none is omitted: the file
// stays as close to hand-written YAML as the round trip allows.
const agentObject = (agent: string[]): Record<string, unknown> => (
  agent.length === 0 ? {} : { agent: agent.length === 1 ? agent[0] : agent }
);

const ruleObject = (rule: FileRule): Record<string, unknown> => ({
  type: rule.type,
  text: rule.text,
  ...(rule.enabled ? {} : { enabled: false }),
  ...agentObject(rule.agent),
});

const rulesFor = (db: SqlDb, setId: string): FileRule[] => listRules(db, setId).map((rule) => ({
  type: rule.type,
  text: rule.text,
  agent: agentList(rule.agent),
  enabled: rule.enabled === 1,
}));

const setObject = (
  db: SqlDb,
  setId: string,
  name: string,
  description: string,
  agent: string[],
): Record<string, unknown> => ({
  version: FORMAT_VERSION,
  name,
  ...(description ? { description } : {}),
  ...agentObject(agent),
  rules: rulesFor(db, setId).map(ruleObject),
});

const localObject = (
  db: SqlDb,
  setId: string,
  name: string,
  description: string,
  agent: string[],
): Record<string, unknown> => ({
  version: FORMAT_VERSION,
  name,
  ...(description ? { description } : {}),
  ...agentObject(agent),
  rules: rulesFor(db, setId).map(ruleObject),
});

export const removeSetFile = async (db: SqlDb, setId: string, projectId: string | null): Promise<void> => {
  const file = projectId
    ? (() => {
      const project = getProject(db, projectId);
      const fileId = privateSetFileId(setId);
      return project && fileId ? projectSetFile(project.root_directory, fileId) : null;
    })()
    : globalSetFile(setId);
  if (!file) return;
  await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
};

const syncErrorFor = (file: string): boolean => lastSyncErrors.some((error) => error.file === file);

export type PersistScope = {
  projectIds?: Iterable<string>;
  setIds?: Iterable<string>;
};

export const persistAllFiles = async (db: SqlDb, scope: PersistScope = {}): Promise<ApiFileError[]> => {
  const errors: ApiFileError[] = [];
  const all = scope.projectIds === undefined && scope.setIds === undefined;
  const touchedProjects = new Set(scope.projectIds ?? []);
  const touchedSets = new Set(scope.setIds ?? []);
  const projectTouched = (id: string): boolean => all || touchedProjects.has(id);
  const setTouched = (id: string): boolean => all || touchedSets.has(id);
  const sets = listRuleSets(db);
  const globals = sets.filter((set) => set.project_id === null);
  const globalDirectory = globalRulesDirectory();
  try {
    await fs.mkdir(globalDirectory, { recursive: true });
    for (const set of globals) {
      if (!SET_ID_PATTERN.test(set.id)) {
        errors.push(fail(globalDirectory, `cannot write set id "${set.id}" as a file name`));
        continue;
      }
      const file = globalSetFile(set.id);
      if (syncErrorFor(file)) {
        if (setTouched(set.id)) errors.push(errorAt(file, '', 'the file has an error; the change was not written'));
        continue;
      }
      try {
        await writeYaml(file, setObject(db, set.id, set.name, set.description, agentList(set.agent)), 0o600);
      } catch (error) {
        errors.push(fail(file, error));
      }
    }
  } catch (error) {
    errors.push(fail(globalDirectory, error));
  }

  for (const project of listProjects(db)) {
    const directory = projectRulesDirectory(project.root_directory);
    try {
      const root = await fs.stat(project.root_directory).catch(() => null);
      if (!root || !root.isDirectory()) {
        const cached = sets.filter((set) => set.project_id === project.id);
        const touched = projectTouched(project.id) || cached.some((set) => setTouched(set.id));
        // A project with no directory can only own private set files; a change
        // to such a set cannot be written, so it is reported instead of lost.
        if (touched && cached.length > 0) {
          errors.push(errorAt(
            directory,
            '',
            'the project directory is missing; the change was not written',
          ));
        }
        continue;
      }
      for (const privateSet of sets.filter((set) => set.project_id === project.id)) {
        const fileId = privateSetFileId(privateSet.id);
        if (!fileId) {
          errors.push(fail(directory, `cannot write set id "${privateSet.id}" as a file name`));
          continue;
        }
        const file = projectSetFile(project.root_directory, fileId);
        if (syncErrorFor(file)) {
          if (projectTouched(project.id) || setTouched(privateSet.id)) {
            errors.push(errorAt(file, '', 'the file has an error; the change was not written'));
          }
          continue;
        }
        try {
          await writeYaml(
            file,
            localObject(db, privateSet.id, privateSet.name, privateSet.description, agentList(privateSet.agent)),
          );
        } catch (error) {
          errors.push(fail(file, error));
        }
      }
    } catch (error) {
      errors.push(fail(directory, error));
    }
  }

  lastPersistErrors = errors;
  if (errors.length === 0 && lastSyncErrors.length === 0) {
    // The files now hold what the database held. Record their signature so
    // the next request does not rebuild the rows and invalidate rule ids the
    // panel just received. A later agent edit changes the signature.
    try {
      lastSignature = signatureOf(await sourcesFor(db));
    } catch (error) {
      lastSignature = null;
      lastSyncErrors = [fail(globalRulesDirectory(), error)];
    }
  }
  return errors;
};

