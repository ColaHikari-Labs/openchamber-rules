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
  /** The agents this rule names itself; empty when it inherits its set's scope. */
  agent: string[];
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
  /** Rules that name no effective agent; they reach every session through the instructions channel. */
  all: ComposeResult;
  /** agent -> every rule whose effective agents name it. A rule may appear in several texts. */
  byAgent: Map<string, ComposeResult>;
};

/**
 * A rule's own agent wins; only a rule that names none inherits the set's.
 * A rule may therefore name an agent its set does not, and a rule inside a
 * scoped set may leave that scope.
 */
export const effectiveAgents = (rule: ComposeRule, set: ComposeSet): string[] => (
  rule.agent.length > 0 ? rule.agent : set.agent
);

/**
 * Splits a composition into the agent-less text and one text per named agent.
 * The split is per rule, not per set: each rule lands in the text of its
 * effective agents, so one set can feed several texts and a set-wide scope is
 * only the rule default. Each rule is in `all` or in named texts, never both,
 * and one agent's long list cannot push another's rules out.
 */
export const composePartition = (sets: ComposeSet[], budget: number = INSTRUCTIONS_BUDGET): ComposePartition => {
  const plainSets: ComposeSet[] = [];
  const namedSets = new Map<string, ComposeSet[]>();
  for (const set of sets) {
    const plainRules: ComposeRule[] = [];
    const rulesByAgent = new Map<string, ComposeRule[]>();
    for (const rule of set.rules) {
      const agents = effectiveAgents(rule, set);
      if (agents.length === 0) {
        plainRules.push(rule);
        continue;
      }
      for (const agent of agents) {
        const agentRules = rulesByAgent.get(agent) ?? [];
        agentRules.push(rule);
        rulesByAgent.set(agent, agentRules);
      }
    }
    if (plainRules.length > 0) plainSets.push({ ...set, rules: plainRules });
    for (const [agent, rules] of rulesByAgent) {
      const agentSets = namedSets.get(agent) ?? [];
      agentSets.push({ ...set, rules });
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
