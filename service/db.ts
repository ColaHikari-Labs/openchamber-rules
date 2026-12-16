// SQLite for the Rules extension. No dependency is added: the runtime's own
// builtin is used, `node:sqlite` on Node and Electron, `bun:sqlite` on Bun,
// the same pair the OpenChamber server uses for its message index.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { agentColumn, privateSetId, type RuleType } from '../shared.ts';

export { RULE_TYPES, isRuleType } from '../shared.ts';
export type { RuleType } from '../shared.ts';

export type SqlResult = { changes: number; lastInsertRowid: number | bigint };

export type SqlDb = {
  exec: (sql: string) => void;
  all: <T>(sql: string, params?: unknown[]) => T[];
  get: <T>(sql: string, params?: unknown[]) => T | null;
  run: (sql: string, params?: unknown[]) => void;
  transaction: <T>(work: () => T) => T;
  close: () => void;
};

const wrap = (raw: any, prepare: (sql: string) => any): SqlDb => {
  const statements = new Map<string, any>();
  const statement = (sql: string) => {
    let prepared = statements.get(sql);
    if (!prepared) {
      prepared = prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };
  return {
    exec: (sql) => raw.exec(sql),
    all: (sql, params = []) => statement(sql).all(...params),
    get: (sql, params = []) => statement(sql).get(...params) ?? null,
    run: (sql, params = []) => {
      statement(sql).run(...params);
    },
    transaction: (work) => {
      raw.exec('BEGIN');
      try {
        const result = work();
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => {
      statements.clear();
      raw.close();
    },
  };
};

let opener: ((file: string) => SqlDb) | null | undefined;

const loadOpener = (): ((file: string) => SqlDb) | null => {
  if (opener !== undefined) return opener;
  opener = null;
  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = (process as any).getBuiltinModule?.('node:sqlite') ?? require('node:sqlite');
    new DatabaseSync(':memory:').close();
    opener = (file) => {
      const db = new DatabaseSync(file);
      return wrap(db, (sql) => db.prepare(sql));
    };
    return opener;
  } catch {
    // Not Node, or a Node without node:sqlite; try Bun next.
  }
  try {
    const require = createRequire(import.meta.url);
    const { Database } = require('bun:sqlite');
    new Database(':memory:').close();
    opener = (file) => {
      const db = new Database(file);
      return wrap(db, (sql) => db.query(sql));
    };
  } catch {
    // No SQLite runtime at all.
  }
  return opener;
};

export type DirectoryKind = 'root' | 'worktree' | 'session';

export type ProjectRow = {
  id: string;
  name: string;
  root_directory: string;
  git_common_dir: string | null;
  last_seen_at: number;
};

export type ProjectDirectoryRow = {
  directory: string;
  project_id: string;
  kind: DirectoryKind;
  last_seen_at: number;
};

export type RuleSetRow = {
  id: string;
  name: string;
  description: string;
  /** Comma-joined agent names; NULL when the whole set reaches every agent. */
  agent: string | null;
  project_id: string | null;
  position: number;
  created_at: number;
  updated_at: number;
};

export type RuleRow = {
  id: string;
  rule_set_id: string;
  type: RuleType;
  text: string;
  /** Comma-joined agent names; NULL when the rule inherits its set's scope. */
  agent: string | null;
  position: number;
  enabled: number;
  created_at: number;
  updated_at: number;
};

export type InjectionRow = {
  directory: string;
  text_hash: string;
  text: string;
  dropped: string;
  chars: number;
  injected_at: number;
};

/**
 * The schema is also the contract: a private set belongs to its project, types
 * and flags are checked, and deleting a set or a project takes its rules and
 * injections with it. Every constraint holds for a caller that never touched
 * the panel.
 */
const SCHEMA_VERSION = 9;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL DEFAULT '',
  root_directory TEXT NOT NULL UNIQUE,
  git_common_dir TEXT,
  last_seen_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_directories (
  directory    TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('root','worktree','session')),
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_sets (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '',
  agent       TEXT,
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id          TEXT PRIMARY KEY,
  rule_set_id TEXT NOT NULL REFERENCES rule_sets(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('required','expected','preferred')),
  text        TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 20000),
  agent       TEXT,
  position    INTEGER NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS injections (
  directory   TEXT PRIMARY KEY REFERENCES project_directories(directory) ON DELETE CASCADE,
  text_hash   TEXT NOT NULL,
  text        TEXT NOT NULL,
  dropped     TEXT NOT NULL DEFAULT '[]',
  chars       INTEGER NOT NULL,
  injected_at INTEGER NOT NULL
);
`;

/** Opens the database, enables WAL and foreign keys, and applies `user_version` migrations. */
export const openDatabase = (file: string): SqlDb => {
  const open = loadOpener();
  if (!open) throw new Error('No SQLite runtime in this process (node:sqlite or bun:sqlite is required).');
  const db = open(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
};

/**
 * One transaction for the schema and the version, and every statement is
 * idempotent: a start killed midway leaves a database the next start can finish
 * instead of one that refuses to open. `user_version` is set last.
 *
 * The cache has no compatibility path: a database whose schema predates the
 * current one is discarded and rebuilt from the YAML files. Its contents are
 * only a cache of those files, so keeping a broken old table is worse than
 * losing it.
 */
const migrate = (db: SqlDb): void => {
  const row = db.get<{ user_version: number }>('PRAGMA user_version');
  const version = Number(row?.user_version ?? 0);
  const rules = db.get<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = 'rules'",
  );
  const ruleSets = db.get<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = 'rule_sets'",
  );
  const ruleColumns = rules
    ? db.all<{ name: string }>("SELECT name FROM pragma_table_info('rules')")
    : [];
  const setColumns = ruleSets
    ? db.all<{ name: string }>("SELECT name FROM pragma_table_info('rule_sets')")
    : [];
  // The agent scope belongs to both levels: a rule may override its set. A
  // database from before rule-level scope (a v8 one) has no `rules.agent`, and
  // one from before set-level scope has no `rule_sets.agent`; either is rebuilt
  // from the files.
  const current = Boolean(
    rules
    && ruleSets
    && rules.sql.includes("'required'")
    && ruleColumns.some((column) => column.name === 'text')
    && ruleColumns.some((column) => column.name === 'agent')
    && setColumns.some((column) => column.name === 'agent'),
  );
  if (current) {
    if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of [
      // Removed with project linking; an upgraded install still holds it.
      'project_set_links',
      'injections',
      'project_rule_sets',
      'rules',
      'rule_sets',
      'project_directories',
      'projects',
    ]) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

export const isUniqueViolation = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY/i.test(message);
};

const nowMs = (now?: number): number => (typeof now === 'number' ? now : Date.now());

export const createId = (prefix: string): string => `${prefix}${randomUUID()}`;

/* Projects and the directories that receive instructions. */

export const upsertProject = (
  db: SqlDb,
  project: { id: string; name: string; rootDirectory: string; gitCommonDir?: string | null; now?: number },
): void => {
  db.run(
    `INSERT INTO projects (id, name, root_directory, git_common_dir, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       root_directory = excluded.root_directory,
       git_common_dir = COALESCE(excluded.git_common_dir, projects.git_common_dir),
       last_seen_at = excluded.last_seen_at`,
    [project.id, project.name, project.rootDirectory, project.gitCommonDir ?? null, nowMs(project.now)],
  );
};

export const getProject = (db: SqlDb, id: string): ProjectRow | null => (
  db.get<ProjectRow>('SELECT * FROM projects WHERE id = ?', [id])
);

export const listProjects = (db: SqlDb): ProjectRow[] => (
  db.all<ProjectRow>('SELECT * FROM projects ORDER BY name, id')
);

export const getProjectByRoot = (db: SqlDb, rootDirectory: string): ProjectRow | null => (
  db.get<ProjectRow>('SELECT * FROM projects WHERE root_directory = ?', [rootDirectory])
);

export const setProjectGitCommonDir = (db: SqlDb, id: string, gitCommonDir: string | null): void => {
  db.run('UPDATE projects SET git_common_dir = ? WHERE id = ?', [gitCommonDir, id]);
};

export const upsertDirectory = (
  db: SqlDb,
  directory: string,
  projectId: string,
  kind: DirectoryKind,
  now?: number,
): void => {
  db.run(
    `INSERT INTO project_directories (directory, project_id, kind, last_seen_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(directory) DO UPDATE SET
       project_id = excluded.project_id,
       kind = excluded.kind,
       last_seen_at = excluded.last_seen_at`,
    [directory, projectId, kind, nowMs(now)],
  );
};

export const getDirectory = (db: SqlDb, directory: string): ProjectDirectoryRow | null => (
  db.get<ProjectDirectoryRow>('SELECT * FROM project_directories WHERE directory = ?', [directory])
);

export const listDirectories = (db: SqlDb, projectId: string): ProjectDirectoryRow[] => (
  db.all<ProjectDirectoryRow>(
    'SELECT * FROM project_directories WHERE project_id = ? ORDER BY kind, directory',
    [projectId],
  )
);

/** Drops the worktree and session directories of a project that no longer exist on disk. */
export const pruneMissingDirectories = (db: SqlDb, projectId: string, keep: string[], missing: Set<string>): string[] => {
  const removed: string[] = [];
  for (const row of listDirectories(db, projectId)) {
    if (row.kind === 'root' || keep.includes(row.directory) || !missing.has(row.directory)) continue;
    db.run('DELETE FROM project_directories WHERE directory = ?', [row.directory]);
    removed.push(row.directory);
  }
  return removed;
};

/** Drops one directory row (and, by cascade, its stored injection). */
export const deleteDirectory = (db: SqlDb, directory: string, projectId: string): void => {
  db.run('DELETE FROM project_directories WHERE directory = ? AND project_id = ?', [directory, projectId]);
};

/* Rule sets. `project_id` null is a global set; a private set belongs to one project. */

export const createRuleSet = (
  db: SqlDb,
  input: { name: string; description?: string; agent?: string[]; projectId?: string | null; now?: number },
): RuleSetRow => {
  const now = nowMs(input.now);
  // The file name is the id slug: readable, stable across a rebuild from YAML,
  // and unique because a private set namespaces its slug with its project.
  const base = input.name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'set';
  let id = input.projectId ? privateSetId(input.projectId, base) : base;
  let suffix = 2;
  while (getRuleSet(db, id)) {
    id = input.projectId ? privateSetId(input.projectId, `${base}-${suffix++}`) : `${base}-${suffix++}`;
  }
  let position = 0;
  if (input.projectId) {
    const last = db.get<{ position: number | null }>(
      'SELECT MAX(position) AS position FROM rule_sets WHERE project_id = ?',
      [input.projectId],
    );
    position = (last?.position ?? -1) + 1;
  }
  db.run(
    `INSERT INTO rule_sets (id, name, description, agent, project_id, position, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.description ?? '',
      agentColumn(input.agent ?? []),
      input.projectId ?? null,
      position,
      now,
      now,
    ],
  );
  return getRuleSet(db, id)!;
};

export const getRuleSet = (db: SqlDb, id: string): RuleSetRow | null => (
  db.get<RuleSetRow>('SELECT * FROM rule_sets WHERE id = ?', [id])
);

export const listRuleSets = (db: SqlDb): RuleSetRow[] => (
  db.all<RuleSetRow>('SELECT * FROM rule_sets ORDER BY project_id IS NOT NULL, project_id, position, name, id')
);

export const listProjectRuleSets = (db: SqlDb, projectId: string): RuleSetRow[] => (
  db.all<RuleSetRow>('SELECT * FROM rule_sets WHERE project_id = ? ORDER BY position, created_at, id', [projectId])
);

export const reorderProjectRuleSets = (db: SqlDb, projectId: string, ruleSetIds: string[]): void => {
  const current = listProjectRuleSets(db, projectId).map((set) => set.id);
  if (ruleSetIds.length !== current.length || new Set(ruleSetIds).size !== ruleSetIds.length) {
    throw new Error('The order must name every private set exactly once.');
  }
  for (const id of ruleSetIds) {
    if (!current.includes(id)) throw new Error('The order names a set this project does not own.');
  }
  ruleSetIds.forEach((ruleSetId, position) => {
    db.run('UPDATE rule_sets SET position = ? WHERE project_id = ? AND id = ?', [position, projectId, ruleSetId]);
  });
};

export const updateRuleSet = (
  db: SqlDb,
  id: string,
  patch: { name?: string; description?: string; agent?: string[]; now?: number },
): RuleSetRow | null => {
  const current = getRuleSet(db, id);
  if (!current) return null;
  db.run(
    'UPDATE rule_sets SET name = ?, description = ?, agent = ?, updated_at = ? WHERE id = ?',
    [
      patch.name ?? current.name,
      patch.description ?? current.description,
      patch.agent === undefined ? current.agent : agentColumn(patch.agent),
      nowMs(patch.now),
      id,
    ],
  );
  return getRuleSet(db, id);
};

export const deleteRuleSet = (db: SqlDb, id: string): boolean => {
  const before = getRuleSet(db, id);
  if (!before) return false;
  db.run('DELETE FROM rule_sets WHERE id = ?', [id]);
  return true;
};

/* Rules. */

export const createRule = (
  db: SqlDb,
  input: { ruleSetId: string; type: RuleType; text: string; agent?: string[]; enabled?: boolean; now?: number },
): RuleRow => {
  const now = nowMs(input.now);
  const id = createId('r_');
  const last = db.get<{ position: number | null }>(
    'SELECT MAX(position) AS position FROM rules WHERE rule_set_id = ?',
    [input.ruleSetId],
  );
  const position = (last?.position ?? -1) + 1;
  db.run(
    `INSERT INTO rules (id, rule_set_id, type, text, agent, position, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.ruleSetId,
      input.type,
      input.text,
      agentColumn(input.agent ?? []),
      position,
      input.enabled === false ? 0 : 1,
      now,
      now,
    ],
  );
  return getRule(db, id)!;
};

export const getRule = (db: SqlDb, id: string): RuleRow | null => (
  db.get<RuleRow>('SELECT * FROM rules WHERE id = ?', [id])
);

export const listRules = (db: SqlDb, ruleSetId: string): RuleRow[] => (
  db.all<RuleRow>('SELECT * FROM rules WHERE rule_set_id = ? ORDER BY position, id', [ruleSetId])
);

export const listAllRules = (db: SqlDb): RuleRow[] => (
  db.all<RuleRow>('SELECT * FROM rules ORDER BY rule_set_id, position, id')
);

export const updateRule = (
  db: SqlDb,
  id: string,
  patch: { type?: RuleType; text?: string; agent?: string[]; enabled?: boolean; now?: number },
): RuleRow | null => {
  const current = getRule(db, id);
  if (!current) return null;
  db.run(
    `UPDATE rules SET type = ?, text = ?, agent = ?, enabled = ?, updated_at = ? WHERE id = ?`,
    [
      patch.type ?? current.type,
      patch.text ?? current.text,
      patch.agent === undefined ? current.agent : agentColumn(patch.agent),
      patch.enabled === undefined ? current.enabled : patch.enabled ? 1 : 0,
      nowMs(patch.now),
      id,
    ],
  );
  return getRule(db, id);
};

export const deleteRule = (db: SqlDb, id: string): boolean => {
  if (!getRule(db, id)) return false;
  db.run('DELETE FROM rules WHERE id = ?', [id]);
  return true;
};

export const reorderRules = (db: SqlDb, ruleSetId: string, ids: string[], now?: number): void => {
  const current = listRules(db, ruleSetId).map((rule) => rule.id);
  if (ids.length !== current.length || new Set(ids).size !== ids.length) {
    throw new Error('The order must name every rule of the set exactly once.');
  }
  for (const id of ids) {
    if (!current.includes(id)) throw new Error('The order names a rule that is not in this set.');
  }
  const stamp = nowMs(now);
  ids.forEach((id, position) => {
    db.run('UPDATE rules SET position = ?, updated_at = ? WHERE id = ?', [position, stamp, id]);
  });
};

/* Global sets: every project reads all of them, ordered by id. */

export const listGlobalRuleSets = (db: SqlDb): RuleSetRow[] => (
  db.all<RuleSetRow>('SELECT * FROM rule_sets WHERE project_id IS NULL ORDER BY id')
);

/* What each directory was last told. */

export const getInjection = (db: SqlDb, directory: string): InjectionRow | null => (
  db.get<InjectionRow>('SELECT * FROM injections WHERE directory = ?', [directory])
);

export const listInjections = (db: SqlDb, projectId: string): InjectionRow[] => (
  db.all<InjectionRow>(
    `SELECT injections.* FROM injections
     JOIN project_directories ON project_directories.directory = injections.directory
     WHERE project_directories.project_id = ?
     ORDER BY injections.directory`,
    [projectId],
  )
);

export const saveInjection = (
  db: SqlDb,
  directory: string,
  input: { textHash: string; text: string; dropped: string; chars: number; now?: number },
): void => {
  db.run(
    `INSERT INTO injections (directory, text_hash, text, dropped, chars, injected_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(directory) DO UPDATE SET
       text_hash = excluded.text_hash,
       text = excluded.text,
       dropped = excluded.dropped,
       chars = excluded.chars,
       injected_at = excluded.injected_at`,
    [directory, input.textHash, input.text, input.dropped, input.chars, nowMs(input.now)],
  );
};

export const deleteInjection = (db: SqlDb, directory: string): void => {
  db.run('DELETE FROM injections WHERE directory = ?', [directory]);
};
