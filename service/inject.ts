// Writes the composed text where the agent reads it. The hash comparison is
// what keeps an unrelated change from rewriting every directory, and a failed
// write for one directory never hides the result of the others.
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from './db.ts';
import type { SqlDb } from './db.ts';
import { composePartition, type ComposeResult, type ComposeSet, type DroppedRule } from './compose.ts';
import { projectTargets, readGlobalComposition, readProjectComposition } from './model.ts';
import type { ApiInjectReport } from '../shared.ts';

export type InstructionsHost = {
  setInstructions: (directory: string, text: string) => Promise<unknown>;
};

export type InjectOptions = {
  /** Write the text even when the stored hash matches, for a rewrite the user asked for. */
  force?: boolean;
};

/** One agent name mapped to the text only that agent reads. */
export type AgentTexts = Record<string, string>;

/** The plugin payload: global texts under `*`, project-private texts under each directory. */
export type RulesPayload = {
  version: 1;
  [key: string]: AgentTexts | 1;
};

/**
 * `<package>/rules.json`, next to the bundled `service/main.js`.
 * `OPENCHAMBER_RULES_PLUGIN_FILE` exists so tests and a relocated package can
 * point at a scratch file instead of the installed one.
 */
export const rulesJsonFile = (): string => (
  process.env.OPENCHAMBER_RULES_PLUGIN_FILE || fileURLToPath(new URL('../rules.json', import.meta.url))
);

const textsOf = (byAgent: Map<string, ComposeResult>): AgentTexts => (
  Object.fromEntries([...byAgent].map(([agent, result]) => [agent, result.text]))
);

/**
 * Global sets are project-independent, so their agent-scoped rules go under `*`.
 * A project's private sets only apply under that project's directories. The
 * plugin merges `*` with every directory key covering the session, so the two
 * are never merged here: a directory key that repeated the global text would
 * inject it twice.
 */
export const buildRulesPayload = (db: SqlDb): RulesPayload => {
  const payload: RulesPayload = {
    version: 1,
    '*': textsOf(composePartition(readGlobalComposition(db)).byAgent),
  };
  for (const project of store.listProjects(db)) {
    const privateSets: ComposeSet[] = (readProjectComposition(db, project.id) ?? [])
      .filter((set) => set.scope === 'private');
    const texts = textsOf(composePartition(privateSets).byAgent);
    if (Object.keys(texts).length === 0) continue;
    for (const directory of projectTargets(db, project.id)) payload[directory] = texts;
  }
  return payload;
};

/** Writes the payload through a temp file in the same directory, skipping an unchanged file. */
export const writeRulesPayload = async (file: string, payload: RulesPayload): Promise<boolean> => {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const existing = await readFile(file, 'utf8').catch(() => null);
  if (existing === serialized) return false;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, serialized, 'utf8');
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return true;
};

const messageOf = (error: unknown): string => (
  error instanceof Error ? error.message : String(error)
);

/** Recomputes one project and writes every root whose text changed. */
export const injectProject = async (
  db: SqlDb,
  host: InstructionsHost,
  projectId: string,
  now: number = Date.now(),
  options: InjectOptions = {},
): Promise<ApiInjectReport | null> => {
  const sets = readProjectComposition(db, projectId);
  if (!sets) return null;
  const result = composePartition(sets).all;
  const dropped: DroppedRule[] = result.dropped;
  const droppedJson = JSON.stringify(dropped);
  const directories: ApiInjectReport['directories'] = [];
  const targets = projectTargets(db, projectId);

  for (const directory of targets) {
    const existing = store.getInjection(db, directory);
    if (!options.force && existing && existing.text_hash === result.hash) {
      // The text is unchanged, but which rules were dropped may not be: refresh
      // the record without rewriting the instructions or moving injected_at.
      if (existing.dropped !== droppedJson || existing.chars !== result.chars) {
        store.saveInjection(db, directory, {
          textHash: result.hash,
          text: result.text,
          dropped: droppedJson,
          chars: result.chars,
          now: existing.injected_at,
        });
      }
      directories.push({ directory, chars: result.chars, changed: false });
      continue;
    }
    if (!options.force && !existing && result.chars === 0) continue;
    try {
      await host.setInstructions(directory, result.text);
      if (result.chars === 0) store.deleteInjection(db, directory);
      else {
        store.saveInjection(db, directory, {
          textHash: result.hash,
          text: result.text,
          dropped: droppedJson,
          chars: result.chars,
          now,
        });
      }
      directories.push({ directory, chars: result.chars, changed: true });
    } catch (error) {
      directories.push({ directory, chars: result.chars, changed: false, error: messageOf(error) });
    }
  }

  // A stored directory that is no longer a target (a worktree nested inside the
  // root) must not keep an old copy: the host would still join it into that
  // directory's sessions. Directories that left the disk are pruned by the sync,
  // which clears their text before the rows go away.
  for (const row of store.listDirectories(db, projectId)) {
    if (targets.includes(row.directory)) continue;
    if (!store.getInjection(db, row.directory)) continue;
    try {
      await host.setInstructions(row.directory, '');
      store.deleteInjection(db, row.directory);
      directories.push({ directory: row.directory, chars: 0, changed: true });
    } catch (error) {
      directories.push({ directory: row.directory, chars: 0, changed: false, error: messageOf(error) });
    }
  }

  // The plugin file is part of the same injection: a stale payload would keep
  // delivering an agent the rules the instructions channel no longer carries.
  const file = rulesJsonFile();
  try {
    await writeRulesPayload(file, buildRulesPayload(db));
  } catch (error) {
    directories.push({ directory: file, chars: 0, changed: false, error: messageOf(error) });
  }

  return {
    projectId,
    chars: result.chars,
    kept: result.kept,
    dropped,
    directories,
  };
};

export const injectProjects = async (
  db: SqlDb,
  host: InstructionsHost,
  projectIds: string[],
  now: number = Date.now(),
  options: InjectOptions = {},
): Promise<ApiInjectReport[]> => {
  const reports: ApiInjectReport[] = [];
  for (const projectId of [...new Set(projectIds)]) {
    const report = await injectProject(db, host, projectId, now, options);
    if (report) reports.push(report);
  }
  return reports;
};

export const injectAll = async (
  db: SqlDb,
  host: InstructionsHost,
  now: number = Date.now(),
  options: InjectOptions = {},
): Promise<ApiInjectReport[]> => (
  injectProjects(db, host, store.listProjects(db).map((project) => project.id), now, options)
);
