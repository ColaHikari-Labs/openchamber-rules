// The agents a rule set can be scoped to. The YAML format did not gain a new
// field: this only feeds the panel's picker, which still writes the set's
// comma-joined `agent` string.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  AGENT_NAME_PATTERN,
  BUILTIN_AGENTS,
  agentList,
  type ApiAgent,
  type ApiAgentSource,
} from '../shared.ts';
import * as store from './db.ts';
import type { SqlDb } from './db.ts';

const SOURCE_RANK: Record<ApiAgentSource, number> = { builtin: 0, user: 1, project: 2, used: 3 };
const MAX_AGENTS = 200;
/** OpenCode's agent/mode markdown directories (packages/core/src/config/plugin/agent.ts). */
const AGENT_MARKDOWN_DIRS = ['agent', 'agents', 'mode', 'modes'] as const;
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'] as const;

type AgentEntry = {
  name: string;
  mode?: 'primary' | 'subagent';
  hidden?: boolean;
  disabled?: boolean;
};

/**
 * `$OPENCODE_CONFIG_DIR`, else the XDG config root OpenCode itself uses
 * (packages/util/src/global-roots.ts:7).
 */
export const opencodeConfigDirectory = (): string => {
  const override = process.env.OPENCODE_CONFIG_DIR;
  if (override) return path.resolve(override);
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'opencode');
};

const readText = async (file: string): Promise<string | null> => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
};

/** Every `.md` file under `directory`, at any depth. A missing directory is empty, not an error. */
const walkMarkdown = async (directory: string, depth = 0): Promise<string[]> => {
  if (depth > 8) return [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walkMarkdown(full, depth + 1));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(full);
  }
  return files;
};

const asMode = (value: unknown): 'primary' | 'subagent' | undefined => (
  value === 'primary' || value === 'subagent' ? value : undefined
);

/**
 * Agent files declare `mode` in frontmatter. Only that field is read, plus
 * `hidden` / `disabled`; the body is never parsed.
 */
const frontmatter = (text: string | null): Record<string, unknown> => {
  if (!text) return {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match?.[1]) return {};
  try {
    const parsed = parseYaml(match[1]);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
};

const markdownEntries = async (base: string): Promise<AgentEntry[]> => {
  const entries: AgentEntry[] = [];
  for (const folder of AGENT_MARKDOWN_DIRS) {
    for (const file of await walkMarkdown(path.join(base, folder))) {
      // OpenCode names a markdown agent after its file, without `.md`. Only the
      // basename counts here, so nested folders do not invent dotted names.
      const name = path.basename(file, path.extname(file));
      if (!AGENT_NAME_PATTERN.test(name)) continue;
      const meta = frontmatter(await readText(file));
      entries.push({
        name,
        mode: asMode(meta.mode)
          // `mode/` and `modes/` hold primary agents; `agent/` and `agents/`
          // hold subagents. Frontmatter wins when it names a mode.
          ?? (folder === 'mode' || folder === 'modes' ? 'primary' : 'subagent'),
        hidden: meta.hidden === true,
        disabled: meta.disabled === true,
      });
    }
  }
  return entries;
};

export const parseJsonObject = (text: string): Record<string, unknown> => {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  return parsed as Record<string, unknown>;
};

/** Removes `//` and block comments outside strings; the input stays otherwise untouched. */
export const stripJsonComments = (text: string): string => {
  let out = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        index += 2;
        continue;
      }
      if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
};

const readJsonConfig = async (file: string): Promise<Record<string, unknown>> => {
  const raw = await readText(file);
  if (raw === null) return {};
  try {
    return parseJsonObject(raw);
  } catch {
    // A `.jsonc` file may carry comments; a plain `.json` one that does not
    // parse is skipped instead of failing the route.
    if (!file.endsWith('.jsonc')) return {};
  }
  try {
    return parseJsonObject(stripJsonComments(raw));
  } catch {
    return {};
  }
};

/**
 * Both config shapes: the native `agents` map (packages/schema/src/config.ts:61)
 * and the legacy `agent` map. A disabled entry is not an agent the picker can
 * offer; a hidden one is still selectable and is marked.
 */
const configEntries = (config: Record<string, unknown>): AgentEntry[] => {
  const entries: AgentEntry[] = [];
  for (const key of ['agents', 'agent']) {
    const map = config[key];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
      if (!AGENT_NAME_PATTERN.test(name)) continue;
      const entry = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
      entries.push({
        name,
        mode: asMode(entry.mode),
        hidden: entry.hidden === true,
        disabled: entry.disabled === true || entry.disable === true,
      });
    }
  }
  return entries;
};

/** Agent markdown plus both JSON config files of one OpenCode config root. */
const directoryEntries = async (base: string): Promise<AgentEntry[]> => {
  const entries = await markdownEntries(base);
  for (const file of CONFIG_FILES) {
    entries.push(...configEntries(await readJsonConfig(path.join(base, file))));
  }
  return entries;
};

export type AgentQuery = {
  /** The open project's root; null when the panel has no project yet. */
  rootDirectory?: string | null;
};

/**
 * Every agent the panel may offer, deduplicated by name and ordered by source
 * (builtin, user, project, used), alphabetically inside a source. The earliest
 * source wins, so a user agent cannot shadow a built-in. Never throws: a
 * missing directory or unreadable config only removes that source.
 */
export const listAgents = async (db: SqlDb, query: AgentQuery = {}): Promise<ApiAgent[]> => {
  const found = new Map<string, ApiAgent>();
  const add = (source: ApiAgentSource, entry: AgentEntry): void => {
    if (entry.disabled || found.has(entry.name)) return;
    found.set(entry.name, {
      name: entry.name,
      source,
      ...(entry.mode ? { mode: entry.mode } : {}),
      ...(entry.hidden ? { hidden: true } : {}),
    });
  };

  for (const builtin of BUILTIN_AGENTS) {
    add('builtin', { name: builtin.name, mode: builtin.mode });
  }
  for (const entry of await directoryEntries(opencodeConfigDirectory())) add('user', entry);

  if (query.rootDirectory) {
    const root = path.resolve(query.rootDirectory);
    // A project may configure agents at its root or in its own `.opencode`.
    for (const base of [root, path.join(root, '.opencode')]) {
      for (const entry of await directoryEntries(base)) add('project', entry);
    }
  }

  try {
    // rule_sets is rewritten from the files at the start of every request, so
    // it already holds names only the files declare. A set's scope must stay
    // selectable even when no config names its agent, and a rule may name an
    // agent its set does not, so both levels are offered.
    for (const set of store.listRuleSets(db)) {
      for (const name of agentList(set.agent)) {
        if (AGENT_NAME_PATTERN.test(name)) add('used', { name });
      }
    }
    for (const rule of store.listAllRules(db)) {
      for (const name of agentList(rule.agent)) {
        if (AGENT_NAME_PATTERN.test(name)) add('used', { name });
      }
    }
  } catch {
    // A DB that cannot be read still leaves the config sources above.
  }

  return [...found.values()]
    .sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || a.name.localeCompare(b.name, 'en'))
    .slice(0, MAX_AGENTS);
};
