import { describe, expect, test } from 'bun:test';
import { composePartition, composeRules, INSTRUCTIONS_BUDGET, ruleText, textHash, type ComposeSet } from '../service/compose.ts';
import type { RuleType } from '../shared.ts';

const rule = (id: string, type: RuleType, text: string, agent: string[] = []) => ({
  id,
  ruleSetId: `set-${id}`,
  ruleSetName: `Set ${id}`,
  type,
  text,
  agent,
});

const set = (
  id: string,
  rules: ReturnType<typeof rule>[],
  scope: 'global' | 'private' = 'global',
  agent: string[] = [],
): ComposeSet => ({
  id,
  name: id,
  scope,
  agent,
  rules,
});

describe('composition', () => {
  test('orders groups Required, Expected, Preferred', () => {
    const result = composeRules([set('s', [
      rule('p', 'preferred', 'Prefer small functions'),
      rule('r1', 'required', 'Never commit secrets'),
      rule('e', 'expected', 'Name files in kebab case'),
      rule('r2', 'required', 'Run the tests'),
    ])]);
    const headings = ['Required:', 'Expected:', 'Preferred:'].map((heading) => result.text.indexOf(heading));
    expect(headings.every((index) => index >= 0)).toBe(true);
    expect([...headings].sort((a, b) => a - b)).toEqual(headings);
    expect(result.text.indexOf('Never commit secrets')).toBeLessThan(result.text.indexOf('Run the tests'));
  });

  test('keeps the set order it is given within a type', () => {
    const result = composeRules([
      set('private', [rule('1', 'required', 'From the private set')]),
      set('linked', [rule('2', 'required', 'From the linked set')]),
    ]);
    expect(result.text.indexOf('From the private set')).toBeLessThan(result.text.indexOf('From the linked set'));
  });

  test('flattens the rule text into one paragraph', () => {
    expect(ruleText({ text: '  Line one\n\n  line   two ' })).toBe('Line one line two');
    const result = composeRules([set('s', [rule('1', 'required', 'Only one field')])]);
    expect(result.text).toContain('- Only one field');
  });

  test('no rules compose to no text', () => {
    const result = composeRules([]);
    expect(result.text).toBe('');
    expect(result.chars).toBe(0);
    expect(result.dropped).toEqual([]);
  });

  test('is byte-identical for the same input', () => {
    const input = [set('s', [rule('1', 'required', 'One'), rule('2', 'expected', 'Two')])];
    expect(composeRules(input).text).toBe(composeRules(input).text);
    expect(composeRules(input).hash).toBe(textHash(composeRules(input).text));
  });

  test('stays under the budget and drops from Preferred towards Required', () => {
    const rules = [
      rule('r', 'required', 'A Required rule that stays'),
      ...Array.from({ length: 20 }, (_, index) => rule(`p${index}`, 'preferred', `Preferred ${index} ${'x'.repeat(300)}`)),
    ];
    const result = composeRules([set('s', rules)]);
    expect(result.chars).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
    expect(result.text).toContain('A Required rule that stays');
    expect(result.dropped.length).toBeGreaterThan(0);
    expect(result.dropped.every((entry) => entry.type === 'preferred')).toBe(true);
    expect(result.kept + result.dropped.length).toBe(rules.length);
  });

  test('a group that does not fit drops itself and every later group', () => {
    const result = composeRules([set('s', [
      rule('r', 'required', 'Required kept'),
      rule('e', 'expected', `Expected ${'e'.repeat(INSTRUCTIONS_BUDGET)}`),
      rule('p', 'preferred', 'Preferred never reached'),
    ])]);
    expect(result.text).toContain('Required kept');
    expect(result.dropped.map((entry) => entry.ruleId)).toEqual(['e', 'p']);
    expect(result.chars).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
  });

  test('all Required rules over budget are dropped visibly, not silently cut', () => {
    const result = composeRules([set('s', [
      rule('r1', 'required', 'r1 '.repeat(100)),
      rule('r2', 'required', `r2 ${'z'.repeat(INSTRUCTIONS_BUDGET)}`),
      rule('r3', 'required', 'r3'),
    ])]);
    expect(result.dropped.map((entry) => entry.ruleId)).toEqual(['r2', 'r3']);
    expect(result.text).not.toContain('r2');
    expect(result.chars).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
  });

  test('a rule that exactly fills the budget is kept', () => {
    const single = composeRules([set('s', [rule('one', 'required', 'x')])]);
    const headerAndGroup = single.text.replace('x', '');
    const padding = INSTRUCTIONS_BUDGET - headerAndGroup.length;
    const exact = composeRules([set('s', [rule('one', 'required', 'x'.repeat(padding))])]);
    expect(exact.chars).toBe(INSTRUCTIONS_BUDGET);
    expect(exact.dropped).toEqual([]);
    const over = composeRules([set('s', [rule('one', 'required', 'x'.repeat(padding + 1))])]);
    expect(over.chars).toBe(0);
    expect(over.dropped).toHaveLength(1);
  });
});

describe('composition per agent', () => {
  test('the agent-less text and each agent text are a partition, not a superset', () => {
    const partition = composePartition([
      set('plain', [rule('plain-rule', 'required', 'Every agent reads this')]),
      set('plan', [rule('plan-rule', 'required', 'Plan reads this')], 'global', ['plan']),
      set('both', [rule('both-rule', 'required', 'Plan and build read this')], 'global', ['plan', 'build']),
    ]);
    expect(partition.all.text).toContain('Every agent reads this');
    expect(partition.all.text).not.toContain('Plan reads this');
    expect(partition.all.text).not.toContain('Plan and build read this');
    const plan = partition.byAgent.get('plan')!.text;
    expect(plan).toContain('Plan reads this');
    expect(plan).toContain('Plan and build read this');
    expect(plan).not.toContain('Every agent reads this');
    const build = partition.byAgent.get('build')!.text;
    expect(build).toContain('Plan and build read this');
    expect(build).not.toContain('Every agent reads this');
  });

  test('a set that names agents never appears in the agent-less text', () => {
    const partition = composePartition([
      set('scoped', [rule('one', 'required', 'Only plan reads this')], 'global', ['plan']),
    ]);
    expect(partition.all.text).toBe('');
    expect(partition.all.dropped).toEqual([]);
    expect(partition.byAgent.get('plan')!.text).toContain('Only plan reads this');
  });

  test('an agent with no set of its own gets no text', () => {
    const partition = composePartition([set('plain', [rule('plain', 'required', 'Every agent reads this')])]);
    expect(partition.byAgent.size).toBe(0);
    expect(partition.all.text).toContain('Every agent reads this');
  });

  test('a named agent reads the whole set, not only the rules that mention it', () => {
    const partition = composePartition([
      set('scoped', [
        rule('one', 'required', 'First rule'),
        rule('two', 'expected', 'Second rule'),
      ], 'private', ['plan']),
    ]);
    const plan = partition.byAgent.get('plan')!.text;
    expect(plan).toContain('First rule');
    expect(plan).toContain('Second rule');
  });

  test('each agent has its own budget and its own dropped list', () => {
    const partition = composePartition([
      set('plain', [rule('plain', 'required', 'Every agent reads this')]),
      set('plan', Array.from({ length: 20 }, (_, index) => (
        rule(`p${index}`, 'preferred', `Preferred ${index} ${'x'.repeat(300)}`)
      )), 'global', ['plan']),
      set('build', [rule('b', 'required', 'Build keeps its only rule')], 'global', ['build']),
    ]);
    const plan = partition.byAgent.get('plan')!;
    const build = partition.byAgent.get('build')!;
    expect(plan.chars).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
    expect(plan.dropped.length).toBeGreaterThan(0);
    expect(build.dropped).toEqual([]);
    expect(build.text).toContain('Build keeps its only rule');
    expect(partition.all.dropped).toEqual([]);
    expect(partition.all.text).toContain('Every agent reads this');
  });

  test('the budget of one agent does not shrink another', () => {
    const many = Array.from({ length: 30 }, (_, index) => rule(`r${index}`, 'required', `Rule ${index} ${'y'.repeat(200)}`));
    const partition = composePartition([
      set('s', [rule('plan-rule', 'required', 'Plan text')], 'global', ['plan']),
      set('t', many, 'global', ['build']),
    ]);
    expect(partition.byAgent.get('plan')!.dropped).toEqual([]);
    expect(partition.byAgent.get('build')!.dropped.length).toBeGreaterThan(0);
  });
});

describe('composition with a rule-level agent override', () => {
  test('a rule override wins over its set and does not reach the set agents', () => {
    const partition = composePartition([
      set('scoped', [
        rule('one', 'required', 'Build reads this'),
        rule('two', 'required', 'Plan reads this', ['plan']),
      ], 'global', ['build']),
    ]);
    const build = partition.byAgent.get('build')!.text;
    const plan = partition.byAgent.get('plan')!.text;
    expect(build).toContain('Build reads this');
    expect(build).not.toContain('Plan reads this');
    expect(plan).toContain('Plan reads this');
    expect(plan).not.toContain('Build reads this');
    expect(partition.all.text).toBe('');
  });

  test('a rule without its own agent inherits the set scope', () => {
    const partition = composePartition([
      set('scoped', [
        rule('one', 'required', 'Inherited rule'),
        rule('two', 'expected', 'Second inherited rule'),
      ], 'private', ['plan', 'build']),
    ]);
    for (const agent of ['plan', 'build']) {
      const text = partition.byAgent.get(agent)!.text;
      expect(text).toContain('Inherited rule');
      expect(text).toContain('Second inherited rule');
    }
    expect(partition.all.text).toBe('');
  });

  test('a rule in an unscoped set leaves the all-agent text for its own agent', () => {
    const partition = composePartition([
      set('plain', [
        rule('shared', 'required', 'Every agent reads this'),
        rule('scoped', 'required', 'Only plan reads this', ['plan']),
      ]),
    ]);
    expect(partition.all.text).toContain('Every agent reads this');
    expect(partition.all.text).not.toContain('Only plan reads this');
    expect(partition.byAgent.get('plan')!.text).toContain('Only plan reads this');
    expect(partition.byAgent.get('plan')!.text).not.toContain('Every agent reads this');
  });

  test('a rule may name an agent list of its own and lands in each of those texts', () => {
    const partition = composePartition([
      set('plain', [rule('both', 'required', 'Build and plan read this', ['build', 'plan'])], 'private', ['build']),
    ]);
    expect(partition.byAgent.get('build')!.text).toContain('Build and plan read this');
    expect(partition.byAgent.get('plan')!.text).toContain('Build and plan read this');
    expect(partition.all.text).toBe('');
  });

  test('drops stay per text and name the rule that does not fit there', () => {
    const many = Array.from({ length: 20 }, (_, index) => (
      rule(`p${index}`, 'preferred', `Preferred ${index} ${'x'.repeat(300)}`)
    ));
    const partition = composePartition([
      set('long', many, 'private', ['plan']),
      // In build's text this rule fits; in plan's it sits after the long list
      // and is pushed out, so the drop has to name it there.
      set('scoped', [rule('moved', 'preferred', 'Moved rule', ['plan', 'build'])], 'private', ['build']),
    ]);
    expect(partition.byAgent.get('build')!.dropped).toEqual([]);
    expect(partition.byAgent.get('build')!.text).toContain('Moved rule');
    const plan = partition.byAgent.get('plan')!;
    expect(plan.chars).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
    expect(plan.dropped.map((entry) => entry.ruleId)).toContain('moved');
    expect(plan.dropped.every((entry) => entry.ruleId === 'moved' || entry.ruleId.startsWith('p'))).toBe(true);
    expect(plan.dropped.find((entry) => entry.ruleId === 'moved')?.ruleSetName).toBe('Set moved');
  });
});
