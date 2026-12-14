// Reading the state the panel shows and the composer consumes, plus the two
// paths that discover directories: the panel's workspace sync and a session
// created outside the directories we already know.
import { access } from 'node:fs/promises';
import path from 'node:path';
import * as store from './db.ts';
import type { ProjectRow, RuleSetRow, SqlDb } from './db.ts';
import { composePartition, composeRules, effectiveAgents, INSTRUCTIONS_BUDGET, type ComposeResult, type ComposeSet } from './compose.ts';
import { gitCommonDir } from './git.ts';
import { agentList } from '../shared.ts';
import type { ApiDroppedRule, ApiPreview, ApiProject, ApiRuleSet } from '../shared.ts';

export const normalizeDirectory = (value: string): string => path.resolve(value.trim());

/** `child` is `parent` itself or lives under it. */
export const isSameOrInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const projectForDirectory = (db: SqlDb, directory: string): ProjectRow | null => {
  const resolved = normalizeDirectory(directory);
  const exact = store.getDirectory(db, resolved);
  if (exact) return store.getProject(db, exact.project_id);
  for (const project of store.listProjects(db)) {
    if (isSameOrInside(resolved, project.root_directory)) return project;
    for (const row of store.listDirectories(db, project.id)) {
      if (row.kind !== 'root' && isSameOrInside(resolved, row.directory)) return project;
    }
  }
  return null;
};

/**
 * Every directory that gets its own copy: the project root and each worktree
 * root, except a worktree nested inside another target. The host joins the text
 * of every ancestor directory, so a nested worktree already reads the outer
 * text and writing a second copy would repeat every rule.
 */
export const projectTargets = (db: SqlDb, projectId: string): string[] => {
  const project = store.getProject(db, projectId);
  if (!project) return [];
  const targets = store.listDirectories(db, projectId)
    .filter((row) => row.kind === 'root' || row.kind === 'worktree')
    .map((row) => row.directory);
  const outermost: string[] = [];
  for (const directory of [...new Set([project.root_directory, ...targets])].sort((a, b) => a.length - b.length)) {
    if (!outermost.some((outer) => isSameOrInside(directory, outer))) outermost.push(directory);
  }
  return outermost.sort();
};

const addComposeSet = (db: SqlDb, sets: ComposeSet[], set: RuleSetRow): void => {
  sets.push({
    id: set.id,
    name: set.name,
    scope: set.project_id === null ? 'global' : 'private',
    agent: agentList(set.agent),
    rules: store.listRules(db, set.id)
      .filter((rule) => rule.enabled === 1)
      .map((rule) => ({
        id: rule.id,
        ruleSetId: set.id,
        ruleSetName: set.name,
        type: rule.type,
        text: rule.text,
        agent: agentList(rule.agent),
      })),
  });
};

/** The private sets by position, then every global set by id; disabled rules never enter. */
export const readProjectComposition = (db: SqlDb, projectId: string): ComposeSet[] | null => {
  const project = store.getProject(db, projectId);
  if (!project) return null;
  const sets: ComposeSet[] = [];
  for (const set of store.listProjectRuleSets(db, projectId)) addComposeSet(db, sets, set);
  for (const set of store.listGlobalRuleSets(db)) addComposeSet(db, sets, set);
  return sets;
};

/** Only the global sets, which every project reads. */
export const readGlobalComposition = (db: SqlDb): ComposeSet[] => {
  const sets: ComposeSet[] = [];
  for (const set of store.listGlobalRuleSets(db)) addComposeSet(db, sets, set);
  return sets;
};

/** One part of an agent's text, in the order the plugin joins the parts. */
type AgentPart = { scope: 'global' | 'private'; result: ComposeResult };

/** `plugin/index.js` joins the global and the project parts with a blank line. */
const AGENT_TEXT_SEPARATOR = '\n\n';

export const previewProject = (db: SqlDb, projectId: string): ApiPreview | null => {
  const sets = readProjectComposition(db, projectId);
  if (!sets) return null;
  // The instructions channel carries the sets that name no agent; each named
  // agent gets every set that names it through the plugin payload. Delivery
  // keeps the two compositions apart: the payload holds the global text under
  // `*` and the project's private text under that project's directories, each
  // packed and capped on its own, and the plugin joins them with a blank line.
  // The preview composes the same two texts, so a drop it reports is a drop
  // that happens, in the order and with the length actually delivered.
  const partition = composePartition(sets);
  const globalSets = sets.filter((set) => set.scope === 'global');
  const privateSets = sets.filter((set) => set.scope === 'private');
  const globalAgents = composePartition(globalSets).byAgent;
  const privateAgents = composePartition(privateSets).byAgent;
  // composePartition leaves out an agent whose text kept nothing, because
  // nothing would be delivered. Its drops still have to be shown, so the rules
  // that name it are composed again for that case, rule by rule.
  const scopedTo = (scoped: ComposeSet[], agent: string): ComposeSet[] => scoped
    .map((set) => ({ ...set, rules: set.rules.filter((rule) => effectiveAgents(rule, set).includes(agent)) }))
    .filter((set) => set.rules.length > 0);
  const partOf = (byAgent: Map<string, ComposeResult>, scope: AgentPart['scope'], agent: string): AgentPart => {
    const scoped = scope === 'global' ? globalSets : privateSets;
    return {
      scope,
      result: byAgent.get(agent) ?? composeRules(scopedTo(scoped, agent), INSTRUCTIONS_BUDGET),
    };
  };
  // A rule may name an agent its set does not, so the preview's agent list is
  // the union of both levels' scopes.
  const agentNames = new Set<string>();
  for (const set of sets) {
    for (const agent of set.agent) agentNames.add(agent);
    for (const rule of set.rules) for (const agent of effectiveAgents(rule, set)) agentNames.add(agent);
  }
  const agents = [...agentNames]
    .sort((a, b) => a.localeCompare(b))
    .map((agent) => {
      const both = [partOf(globalAgents, 'global', agent), partOf(privateAgents, 'private', agent)];
      const parts = both.filter((part) => part.result.chars > 0);
      const text = parts.map((part) => part.result.text).join(AGENT_TEXT_SEPARATOR);
      return {
        agent,
        text,
        chars: text.length,
        budget: INSTRUCTIONS_BUDGET,
        kept: both.reduce((sum, part) => sum + part.result.kept, 0),
        dropped: both.flatMap((part) => part.result.dropped),
        parts: parts.length > 1
          ? parts.map((part) => ({ scope: part.scope, chars: part.result.chars, budget: INSTRUCTIONS_BUDGET }))
          : undefined,
      };
    });
  return {
    text: partition.all.text,
    chars: partition.all.chars,
    budget: INSTRUCTIONS_BUDGET,
    kept: partition.all.kept,
    dropped: partition.all.dropped,
    agents,
  };
};

const parseDropped = (value: string): ApiDroppedRule[] => {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as ApiDroppedRule[] : [];
  } catch {
    return [];
  }
};

export const toApiRuleSet = (db: SqlDb, set: RuleSetRow, projectName: string | null): ApiRuleSet => ({
  id: set.id,
  name: set.name,
  description: set.description,
  agent: agentList(set.agent),
  projectId: set.project_id,
  projectName,
  scope: set.project_id ? 'private' : 'global',
  rules: store.listRules(db, set.id).map((rule) => ({
    id: rule.id,
    ruleSetId: set.id,
    type: rule.type,
    text: rule.text,
    position: rule.position,
    enabled: rule.enabled === 1,
    agent: agentList(rule.agent),
  })),
});

export const toApiProject = (db: SqlDb, project: ProjectRow): ApiProject => {
  const privateSets = store.listProjectRuleSets(db, project.id);
  return {
    id: project.id,
    name: project.name,
    rootDirectory: project.root_directory,
    gitCommonDirectory: project.git_common_dir,
    directories: store.listDirectories(db, project.id).map((row) => ({ directory: row.directory, kind: row.kind })),
    privateSets: privateSets.map((set) => toApiRuleSet(db, set, project.name)),
    injections: store.listInjections(db, project.id).map((row) => ({
      directory: row.directory,
      chars: row.chars,
      injectedAt: row.injected_at,
      dropped: parseDropped(row.dropped),
    })),
    lastSeenAt: project.last_seen_at,
  };
};

export const readBootstrap = (
  db: SqlDb,
  input: { projectId?: string | null; directory?: string | null },
): {
  projects: ApiProject[];
  sets: ApiRuleSet[];
  currentProject: ApiProject | null;
  preview: ApiPreview | null;
} => {
  const projects = store.listProjects(db).map((project) => toApiProject(db, project));
  const current = input.projectId
    ? store.getProject(db, input.projectId)
    : input.directory
      ? projectForDirectory(db, input.directory)
      : null;
  const currentProject = current ? projects.find((project) => project.id === current.id) ?? toApiProject(db, current) : null;
  const sets = store.listRuleSets(db)
    .filter((set) => set.project_id === null || set.project_id === current?.id)
    .map((set) => toApiRuleSet(db, set, set.project_id ? current?.name ?? null : null));
  return {
    projects,
    sets,
    currentProject,
    preview: current ? previewProject(db, current.id) : null,
  };
};

export type WorkspaceProjectInput = {
  id: string;
  name?: string;
  directory: string;
  worktrees?: Array<string | { directory: string }>;
};

const exists = async (value: string): Promise<boolean> => {
  try {
    await access(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * The panel's authoritative list of projects and worktrees. A project keeps the
 * id it already has for its root, which is what makes rules imported on another
 * machine reconnect to projects OpenChamber registers under fresh ids.
 * Returns the project ids that were touched and the directories whose rows were
 * pruned (they left the disk, so their stored instruction text has to go too).
 */
export const syncWorkspace = async (
  db: SqlDb,
  projects: WorkspaceProjectInput[],
  now: number = Date.now(),
): Promise<{ projects: string[]; pruned: string[] }> => {
  const prepared = await Promise.all(projects.map(async (input) => {
    const root = normalizeDirectory(input.directory);
    const common = await gitCommonDir(root);
    const worktrees = [...new Set((input.worktrees ?? [])
      .map((entry) => normalizeDirectory(typeof entry === 'string' ? entry : entry.directory))
      .filter((directory) => directory !== root))];
    return { input, root, common, worktrees };
  }));

  const touched: string[] = [];
  const pruned: string[] = [];
  for (const { input, root, common, worktrees } of prepared) {
    const existing = store.getProjectByRoot(db, root);
    const id = existing?.id ?? input.id;
    const previousRoot = store.getProject(db, id)?.root_directory;
    if (previousRoot && previousRoot !== root) {
      // The project moved: its old root stops being a target, and the cached
      // instruction text for that path has to go with the row.
      store.deleteDirectory(db, previousRoot, id);
      pruned.push(previousRoot);
    }
    store.upsertProject(db, {
      id,
      name: input.name ?? existing?.name ?? path.basename(root),
      rootDirectory: root,
      gitCommonDir: common,
      now,
    });
    store.upsertDirectory(db, root, id, 'root', now);
    const keep = [root];
    for (const directory of worktrees) {
      if (!await exists(directory)) continue;
      store.upsertDirectory(db, directory, id, 'worktree', now);
      keep.push(directory);
    }

    const missing = new Set<string>();
    for (const row of store.listDirectories(db, id)) {
      if (keep.includes(row.directory) || await exists(row.directory)) continue;
      missing.add(row.directory);
    }
    pruned.push(...store.pruneMissingDirectories(db, id, keep, missing));
    touched.push(id);
  }
  return { projects: touched, pruned };
};

export type CreatedSessionResolution =
  | { action: 'known' | 'nested' | 'worktree'; projectId: string; directory: string }
  | { action: 'unknown' | 'no-directory' };

/**
 * A session was created in `directory`. Known roots and worktrees are already
 * covered; a subdirectory is covered by its root's text; an unknown directory is
 * matched through git to a project and registered as a worktree root.
 */
export const resolveCreatedSession = async (db: SqlDb, directory: string | null): Promise<CreatedSessionResolution> => {
  if (!directory) return { action: 'no-directory' };
  const resolved = normalizeDirectory(directory);

  const exact = store.getDirectory(db, resolved);
  if (exact) return { action: 'known', projectId: exact.project_id, directory: resolved };

  const inside = projectForDirectory(db, resolved);
  if (inside) return { action: 'nested', projectId: inside.id, directory: resolved };

  const common = await gitCommonDir(resolved);
  if (common) {
    const match = store.listProjects(db).find((project) => (
      project.git_common_dir !== null && path.resolve(project.git_common_dir) === path.resolve(common)
    ));
    if (match) {
      store.upsertDirectory(db, resolved, match.id, 'worktree');
      return { action: 'worktree', projectId: match.id, directory: resolved };
    }
  }
  return { action: 'unknown' };
};
