// Turns the rules a project reads into the one text that is injected for it.
// The composition is pure: same input, byte-identical output, which is what
// lets the service compare hashes instead of writing every time.
import { createHash } from 'node:crypto';
import { SERVICE_INSTRUCTIONS_MAX } from '@openchamber/sdk';
import { TYPE_LABELS, TYPE_ORDER, type RuleType } from '../shared.ts';

/** The host refuses longer text; the budget is the same limit, spent deliberately. */
export const INSTRUCTIONS_BUDGET = SERVICE_INSTRUCTIONS_MAX;

const HEADER = [
  "Project rules for this repository. Follow them together with the repository's own instructions.",
  'Types, strongest first: Required (no exceptions), Expected (unless there is a reason), Preferred (not required).',
  'When two rules conflict, the earlier one wins.',
].join('\n');

export type ComposeRule = {
  id: string;
  ruleSetId: string;
  ruleSetName: string;
  type: RuleType;
  text: string;
};

/** A set as the project reads it: private sets first, then every global set by id. */
export type ComposeSet = {
  id: string;
  name: string;
  scope: 'global' | 'private';
  /** Empty when the whole set reaches every agent; otherwise only those agents read it. */
  agent: string[];
  rules: ComposeRule[];
};

export type DroppedRule = {
  ruleId: string;
  ruleSetId: string;
  ruleSetName: string;
  type: RuleType;
  text: string;
  reason: 'budget';
};

export type ComposeResult = {
  text: string;
  chars: number;
  hash: string;
  kept: number;
  dropped: DroppedRule[];
};

/** Rules are one paragraph: every run of whitespace becomes a single space. */
export const flattenRuleText = (value: string): string => value.replace(/\s+/g, ' ').trim();

export const ruleText = (rule: { text: string }): string => flattenRuleText(rule.text);

export const textHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Packs rules group by group, Required first. A rule that does not fit is
 * dropped, and so is everything after it: the groups that survive are always a
 * prefix of the priority order, so a Preferred never pushes out a Required.
 */
export const composeRules = (sets: ComposeSet[], budget: number = INSTRUCTIONS_BUDGET): ComposeResult => {
  const byType = new Map<RuleType, ComposeRule[]>(TYPE_ORDER.map((type) => [type, []]));
  for (const set of sets) {
    for (const rule of set.rules) byType.get(rule.type)?.push(rule);
  }

  const total = [...byType.values()].reduce((sum, rules) => sum + rules.length, 0);
  if (total === 0) return { text: '', chars: 0, hash: textHash(''), kept: 0, dropped: [] };

  const dropped: DroppedRule[] = [];
  const sections: string[] = [];
  let text = HEADER;
  let closed = false;

  for (const type of TYPE_ORDER) {
    const rules = byType.get(type) ?? [];
    if (rules.length === 0) continue;
    const lines = [`${TYPE_LABELS[type].heading}:`];
    for (const rule of rules) {
      const item = `- ${ruleText(rule)}`;
      if (closed || text.length + 2 + [...lines, item].join('\n').length > budget) {
        closed = true;
        dropped.push({
          ruleId: rule.id,
          ruleSetId: rule.ruleSetId,
          ruleSetName: rule.ruleSetName,
          type: rule.type,
          text: rule.text,
          reason: 'budget',
        });
        continue;
      }
      lines.push(item);
    }
    if (lines.length > 1) {
      sections.push(lines.join('\n'));
      text = `${HEADER}\n\n${sections.join('\n\n')}`;
    }
  }

  // A header with no rule under it says nothing; an empty text removes the injection.
  const kept = total - dropped.length;
  const finalText = kept === 0 ? '' : text;
  return { text: finalText, chars: finalText.length, hash: textHash(finalText), kept, dropped };
};

export type ComposePartition = {
  /** Sets that name no agent; they reach every session through the instructions channel. */
  all: ComposeResult;
  /** agent -> every set that names that agent. A set may appear in several texts. */
  byAgent: Map<string, ComposeResult>;
};

/**
 * Splits a composition into the agent-less text and one text per named agent.
 * The split is per set, not per rule: a set that names no agent is in `all` only,
 * and a set that names agents is in those agents' texts only, whole. Nothing is
 * injected twice, and one agent's long list cannot push another's rules out.
 */
export const composePartition = (sets: ComposeSet[], budget: number = INSTRUCTIONS_BUDGET): ComposePartition => {
  const plainSets: ComposeSet[] = [];
  const namedSets = new Map<string, ComposeSet[]>();
  for (const set of sets) {
    if (set.agent.length === 0) {
      plainSets.push(set);
      continue;
    }
    for (const agent of set.agent) {
      const agentSets = namedSets.get(agent) ?? [];
      agentSets.push(set);
      namedSets.set(agent, agentSets);
    }
  }
  const byAgent = new Map<string, ComposeResult>();
  for (const [agent, agentSets] of namedSets) {
    const result = composeRules(agentSets, budget);
    if (result.chars > 0) byAgent.set(agent, result);
  }
  return { all: composeRules(plainSets, budget), byAgent };
};
