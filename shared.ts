// Types and constants the panel and the service both use. Nothing here touches
// Node or the DOM, so both bundles can import it.

export const RULE_TYPES = ['required', 'expected', 'preferred'] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export const TYPE_ORDER: RuleType[] = ['required', 'expected', 'preferred'];

export const TYPE_LABELS: Record<RuleType, { heading: string; hint: string }> = {
  required: { heading: 'Required', hint: 'must be followed, no exceptions (including prohibitions)' },
  expected: { heading: 'Expected', hint: 'expected unless there is a reason' },
  preferred: { heading: 'Preferred', hint: 'preferred, not required' },
};

export const isRuleType = (value: unknown): value is RuleType => (
  typeof value === 'string' && (RULE_TYPES as readonly string[]).includes(value)
);

/** An agent name a set can be scoped to. Commas are excluded: the DB column joins names with them. */
export const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** A row with no agent inherits: empty on a set means every agent, empty on a rule means the set's scope. */
export const agentList = (value: string | null | undefined): string[] => (
  value ? value.split(',').filter(Boolean) : []
);

/** The `rule_sets.agent` and `rules.agent` columns: NULL when the row names no agent. */
export const agentColumn = (agent: string[]): string | null => (agent.length > 0 ? agent.join(',') : null);

export type ApiAgentSource = 'builtin' | 'user' | 'project' | 'used';

/** One row of `GET /agents`: an agent a set can be scoped to. */
export type ApiAgent = {
  name: string;
  source: ApiAgentSource;
  mode?: 'primary' | 'subagent';
  hidden?: boolean;
};

/**
 * OpenCode's own agents, so a set can name one before any config declares it.
 * This mirrors the OpenCode checkout and drifts with it: the default `build`
 * agent (packages/core/src/agent.ts:13), `plan`
 * (packages/core/src/plugin/plan.ts:12), and the `general` / `explore`
 * subagents (packages/core/src/plugin/agent.ts:87-103). The hidden agents in
 * packages/core/src/agent.ts:120-137 (compaction, title, summary) are
 * deliberately absent: nobody scopes rules to them.
 */
export const BUILTIN_AGENTS: ReadonlyArray<{ name: string; mode: 'primary' | 'subagent' }> = [
  { name: 'build', mode: 'primary' },
  { name: 'plan', mode: 'primary' },
  { name: 'general', mode: 'subagent' },
  { name: 'explore', mode: 'subagent' },
];

export const PRIVATE_SET_PREFIX = 'private:';
export const SET_FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A private set's id namespaces its project and file name, so two projects may use the same file name. */
export const privateSetId = (projectId: string, fileId: string): string => (
  `${PRIVATE_SET_PREFIX}${projectId}:${fileId}`
);

/** The file name (without `.yaml`) a private set is stored under; null when it is unsafe. */
export const privateSetFileId = (setId: string): string | null => {
  if (!setId.startsWith(PRIVATE_SET_PREFIX)) return null;
  const rest = setId.slice(PRIVATE_SET_PREFIX.length);
  const separator = rest.lastIndexOf(':');
  const fileId = separator >= 0 ? rest.slice(separator + 1) : rest;
  return SET_FILE_ID_PATTERN.test(fileId) ? fileId : null;
};

export type ApiRule = {
  id: string;
  ruleSetId: string;
  type: RuleType;
  text: string;
  position: number;
  enabled: boolean;
  /** The agents this one rule is scoped to; empty when it inherits its set's scope. */
  agent: string[];
};

export type ApiRuleSet = {
  id: string;
  name: string;
  description: string;
  /** The agents this whole set is scoped to; empty when it reaches every agent. */
  agent: string[];
  /** null for a global set. */
  projectId: string | null;
  projectName: string | null;
  scope: 'global' | 'private';
  rules: ApiRule[];
};

export type ApiDroppedRule = {
  ruleId: string;
  ruleSetId: string;
  ruleSetName: string;
  type: RuleType;
  text: string;
  reason: 'budget';
};

/** One composed text and what did not fit it. */
export type ApiPreviewText = {
  text: string;
  chars: number;
  budget: number;
  kept: number;
  dropped: ApiDroppedRule[];
  /**
   * Set when the text is delivered as several separately capped parts, joined
   * global part first: each part spends its own budget, so no single cap covers
   * `chars`. Absent when one composition produces the whole text.
   */
  parts?: Array<{ scope: 'global' | 'private'; chars: number; budget: number }>;
};

export type ApiAgentPreview = ApiPreviewText & {
  agent: string;
};

/** The all-agent text is the top level; `agents` holds one text per named agent. */
export type ApiPreview = ApiPreviewText & {
  agents: ApiAgentPreview[];
};

export type ApiInjection = {
  directory: string;
  chars: number;
  injectedAt: number;
  dropped: ApiDroppedRule[];
};

export type ApiProject = {
  id: string;
  name: string;
  rootDirectory: string;
  gitCommonDirectory: string | null;
  directories: Array<{ directory: string; kind: 'root' | 'worktree' | 'session' }>;
  privateSets: ApiRuleSet[];
  injections: ApiInjection[];
  lastSeenAt: number;
};

export type ApiFileError = {
  file: string;
  message: string;
};

export type ApiBootstrap = {
  extension: { id: string; version: string };
  budget: number;
  projects: ApiProject[];
  /** Global sets plus the current project's private sets; never another project's. */
  sets: ApiRuleSet[];
  currentProjectId: string | null;
  currentProject: ApiProject | null;
  preview: ApiPreview | null;
  /** Files that could not be read, parsed or written. Their rules are not applied. */
  fileErrors: ApiFileError[];
  error?: string;
};

export type ApiInjectReport = {
  projectId: string;
  chars: number;
  kept: number;
  dropped: ApiDroppedRule[];
  directories: Array<{ directory: string; chars: number; changed: boolean; error?: string }>;
};
