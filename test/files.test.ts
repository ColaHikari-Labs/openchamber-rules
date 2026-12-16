import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../service/db.ts';
import * as store from '../service/db.ts';
import { composePartition } from '../service/compose.ts';
import { readProjectComposition, toApiRuleSet } from '../service/model.ts';
import { agentList, privateSetFileId } from '../shared.ts';
import {
  getFileErrors,
  globalRulesBase,
  globalRulesDirectory,
  globalSetFile,
  persistAllFiles,
  projectRulesDirectory,
  projectSetFile,
  removeSetFile,
  syncFiles,
} from '../service/files.ts';

const roots: string[] = [];

const makeRoots = async (): Promise<{ root: string; project: string; data: string }> => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'rules-files-'));
  roots.push(base);
  const project = path.join(base, 'project');
  const data = path.join(base, 'data');
  await mkdir(project, { recursive: true });
  await mkdir(data, { recursive: true });
  process.env.OPENCHAMBER_RULES_GLOBAL_DIR = path.join(base, 'global');
  return { root: base, project, data };
};

const clearContent = (db: ReturnType<typeof openDatabase>): void => {
  db.exec('DELETE FROM rules');
  db.exec('DELETE FROM rule_sets');
};

let rootsState: { root: string; project: string; data: string };

beforeEach(async () => {
  rootsState = await makeRoots();
});

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test('a private set id has to name a safe file', () => {
  expect(privateSetFileId('private:p1:project-rules')).toBe('project-rules');
  expect(privateSetFileId('private:project-rules')).toBe('project-rules');
  expect(privateSetFileId('private:../escape')).toBeNull();
  expect(privateSetFileId('private:p1:../escape')).toBeNull();
  expect(privateSetFileId('project-rules')).toBeNull();
});

describe('yaml rule files', () => {
  test('writes one file per global set and a project set', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    const shared = store.createRuleSet(db, { name: 'Shared', description: 'Everywhere', now: 2 });
    expect(shared.id).toBe('shared');
    store.createRule(db, { ruleSetId: shared.id, type: 'required', text: 'Never log secrets. Use the environment.', now: 3 });
    store.createRule(db, { ruleSetId: shared.id, type: 'preferred', text: 'Prefer small diffs', enabled: false, now: 4 });
    const own = store.createRuleSet(db, { name: 'Demo rules', projectId: 'p1', now: 5 });
    store.createRule(db, { ruleSetId: own.id, type: 'required', text: 'Run the checks', now: 6 });

    const errors = await persistAllFiles(db);
    expect(errors).toEqual([]);

    const globalText = await readFile(globalSetFile('shared'), 'utf8');
    expect(globalText).toContain('name: Shared');
    expect(globalText).toContain('Never log secrets');
    expect(globalText).toContain('enabled: false');
    const projectText = await readFile(projectSetFile(project, privateSetFileId(own.id)!), 'utf8');
    expect(projectText).toContain('name: Demo rules');
    expect(projectText).toContain('Run the checks');
    expect(store.listRuleSets(db).map((set) => set.project_id)).toEqual([null, 'p1']);

    clearContent(db);
    await writeFile(globalSetFile('shared'), `${await readFile(globalSetFile('shared'), 'utf8')}\n# re-read\n`, 'utf8');
    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listRuleSets(db).map((set) => set.name).sort()).toEqual(['Demo rules', 'Shared']);
    expect(store.listRules(db, 'shared').map((rule) => rule.text)).toEqual(['Never log secrets. Use the environment.', 'Prefer small diffs']);
  });

  test('writes one file per private set and keeps their order', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    const first = store.createRuleSet(db, { name: 'First', projectId: 'p1', now: 2 });
    const second = store.createRuleSet(db, { name: 'Second', projectId: 'p1', now: 3 });
    store.createRule(db, { ruleSetId: first.id, type: 'required', text: 'First rule', now: 4 });
    store.createRule(db, { ruleSetId: second.id, type: 'required', text: 'Second rule', now: 5 });

    expect(await persistAllFiles(db)).toEqual([]);
    expect(await readFile(projectSetFile(project, 'first'), 'utf8')).toContain('First rule');
    expect(await readFile(projectSetFile(project, 'second'), 'utf8')).toContain('Second rule');

    clearContent(db);
    await writeFile(
      projectSetFile(project, 'first'),
      `${await readFile(projectSetFile(project, 'first'), 'utf8')}\n# re-read\n`,
      'utf8',
    );
    expect((await syncFiles(db)).errors).toEqual([]);
    expect(store.listProjectRuleSets(db, 'p1').map((set) => [set.name, set.position])).toEqual([
      ['First', 0],
      ['Second', 1],
    ]);
  });

  test('reads a hand-written global set and local set', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    await mkdir(globalRulesDirectory(), { recursive: true });
    await mkdir(projectRulesDirectory(project), { recursive: true });
    await writeFile(globalSetFile('engineering'), `version: 1
name: Engineering
description: Shared rules.
rules:
  - type: required
    text: Never log secrets. Use the environment.
  - type: required
    text: Run the checks
    enabled: false
`);
    await writeFile(projectSetFile(project, 'demo'), `version: 1
name: Demo
rules:
  - type: expected
    text: Read the guide
`);

    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listRuleSets(db).map((set) => set.name).sort()).toEqual(['Demo', 'Engineering']);
    expect(store.listRules(db, 'engineering').map((rule) => [rule.text, rule.enabled])).toEqual([
      ['Never log secrets. Use the environment.', 1],
      ['Run the checks', 0],
    ]);
  });

  test('an invalid file keeps the previous rows and reports its path', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    const set = store.createRuleSet(db, { name: 'Kept', now: 2 });
    store.createRule(db, { ruleSetId: set.id, type: 'required', text: 'Still here', now: 3 });
    await persistAllFiles(db);
    const before = store.listRuleSets(db).length;

    await writeFile(globalSetFile('broken'), 'version: 1\nname: Broken\nrules: [\n', 'utf8');
    const synced = await syncFiles(db);
    expect(synced.changed).toBe(false);
    expect(synced.errors.length).toBeGreaterThan(0);
    expect(synced.errors[0].file).toBe(globalSetFile('broken'));
    expect(getFileErrors().length).toBeGreaterThan(0);
    expect(store.listRuleSets(db).length).toBe(before);
  });

  test('an old rule type is rejected with the current names', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    await mkdir(globalRulesDirectory(), { recursive: true });
    await writeFile(globalSetFile('legacy'), `version: 1
name: Legacy
rules:
  - type: must-not
    text: Never log secrets.
`, 'utf8');

    const synced = await syncFiles(db);
    expect(synced.changed).toBe(false);
    expect(synced.errors.some((error) => error.message.includes('required, expected, preferred'))).toBe(true);
    expect(store.listRuleSets(db)).toEqual([]);
  });

  test('missing rule directories keep the last loaded rules', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    store.createRuleSet(db, { name: 'Kept', now: 2 });
    await persistAllFiles(db);
    await rm(globalRulesDirectory(), { recursive: true, force: true });
    await rm(projectRulesDirectory(project), { recursive: true, force: true });
    const synced = await syncFiles(db);
    expect(synced.changed).toBe(false);
    expect(synced.errors.some((error) => error.message.includes('No rule files found'))).toBe(true);
    expect(store.listRuleSets(db).map((set) => set.name)).toEqual(['Kept']);
  });






  test('keeps a rule id when its content did not change', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    const set = store.createRuleSet(db, { name: 'Stable', now: 1 });
    const rule = store.createRule(db, { ruleSetId: set.id, type: 'required', text: 'Stable rule', now: 2 });
    await persistAllFiles(db);
    const file = globalSetFile('stable');
    await writeFile(file, `${await readFile(file, 'utf8')}  - type: preferred
    text: Added later
`, 'utf8');
    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    const rules = store.listRules(db, 'stable');
    expect(rules.find((item) => item.text === 'Stable rule')?.id).toBe(rule.id);
    expect(rules.find((item) => item.text === 'Added later')?.id).not.toBe(rule.id);
  });



  test('a missing project directory does not block other files and keeps its cache', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    store.createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    store.createRuleSet(db, { name: 'Global', now: 3 });
    store.createRule(db, { ruleSetId: 'global', type: 'required', text: 'Base rule', now: 4 });
    await persistAllFiles(db);
    await rm(project, { recursive: true, force: true });
    const file = globalSetFile('global');
    await writeFile(file, `${await readFile(file, 'utf8')}\n  - type: required
    text: Agent edit
`, 'utf8');
    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listRuleSets(db).map((set) => set.name).sort()).toEqual(['Global', 'Private']);
    expect(store.listRules(db, 'global').some((rule) => rule.text === 'Agent edit')).toBe(true);
    const touched = await persistAllFiles(db, { projectIds: ['p1'] });
    expect(touched.some((error) => error.message.includes('project directory is missing'))).toBe(true);
    const unrelated = await persistAllFiles(db, { setIds: ['global'] });
    expect(unrelated).toEqual([]);
  });


  test('a live project file wins over a cached set from a missing project root', async () => {
    const { project, data } = rootsState;
    const moved = path.join(path.dirname(project), 'moved');
    await mkdir(moved, { recursive: true });
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Old', rootDirectory: project, now: 1 });
    store.upsertProject(db, { id: 'p2', name: 'New', rootDirectory: moved, now: 2 });
    store.createRuleSet(db, { name: 'Own rules', projectId: 'p1', now: 3 });
    await persistAllFiles(db);
    await rm(project, { recursive: true, force: true });
    await mkdir(projectRulesDirectory(moved), { recursive: true });
    await writeFile(projectSetFile(moved, 'own-rules'), `version: 1
name: Own rules
rules:
  - type: required
    text: Moved rule
`, 'utf8');

    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listProjectRuleSets(db, 'p1')).toEqual([]);
    expect(store.listProjectRuleSets(db, 'p2').map((set) => set.id)).toEqual(['private:p2:own-rules']);
    expect(store.listRules(db, 'private:p2:own-rules').map((rule) => rule.text)).toEqual(['Moved rule']);
  });

  test('two projects may keep a rule file with the same name', async () => {
    const { project, data } = rootsState;
    const other = path.join(path.dirname(project), 'other');
    await mkdir(other, { recursive: true });
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'One', rootDirectory: project, now: 1 });
    store.upsertProject(db, { id: 'p2', name: 'Two', rootDirectory: other, now: 2 });
    await mkdir(projectRulesDirectory(project), { recursive: true });
    await mkdir(projectRulesDirectory(other), { recursive: true });
    await writeFile(projectSetFile(project, 'project-rules'), `version: 1
name: One rules
rules:
  - type: required
    text: Rule one
`, 'utf8');
    await writeFile(projectSetFile(other, 'project-rules'), `version: 1
name: Two rules
rules:
  - type: required
    text: Rule two
`, 'utf8');

    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listProjectRuleSets(db, 'p1').map((set) => [set.id, set.name])).toEqual([
      ['private:p1:project-rules', 'One rules'],
    ]);
    expect(store.listProjectRuleSets(db, 'p2').map((set) => [set.id, set.name])).toEqual([
      ['private:p2:project-rules', 'Two rules'],
    ]);
    expect(store.listRules(db, 'private:p1:project-rules').map((rule) => rule.text)).toEqual(['Rule one']);
    expect(store.listRules(db, 'private:p2:project-rules').map((rule) => rule.text)).toEqual(['Rule two']);
  });

  test('a write to a healthy set is not failed by another broken file', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.createRuleSet(db, { name: 'Alpha', now: 1 });
    store.createRuleSet(db, { name: 'Beta', now: 2 });
    await persistAllFiles(db);
    await writeFile(globalSetFile('alpha'), 'name: [\n', 'utf8');
    await syncFiles(db);
    store.updateRuleSet(db, 'beta', { name: 'Beta renamed' });
    const errors = await persistAllFiles(db, { setIds: ['beta'] });
    expect(errors).toEqual([]);
    expect(await readFile(globalSetFile('beta'), 'utf8')).toContain('Beta renamed');
  });

  test('deleting a set removes its own file even when that file is invalid', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.createRuleSet(db, { name: 'Shared', now: 1 });
    await persistAllFiles(db);
    const file = globalSetFile('shared');
    await writeFile(file, 'name: [\n', 'utf8');
    await syncFiles(db);
    await removeSetFile(db, 'shared', null);
    store.deleteRuleSet(db, 'shared');
    expect(await persistAllFiles(db, { setIds: ['shared'] })).toEqual([]);
    expect(await readFile(file, 'utf8').catch(() => '')).toBe('');
  });




  test('a panel edit to an invalid file is reported instead of silently skipped', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.createRuleSet(db, { name: 'Shared', now: 1 });
    await persistAllFiles(db);
    const file = globalSetFile('shared');
    await writeFile(file, 'name: [\n', 'utf8');
    await syncFiles(db);
    store.updateRuleSet(db, 'shared', { name: 'Renamed' });
    const errors = await persistAllFiles(db);
    expect(errors.some((error) => error.file === file && error.message.includes('not written'))).toBe(true);
  });


  test('a panel write recreates files after every file disappeared', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.createRuleSet(db, { name: 'Restored', now: 1 });
    await persistAllFiles(db);
    await rm(globalRulesDirectory(), { recursive: true, force: true });
    const synced = await syncFiles(db);
    expect(synced.errors.some((error) => error.message.includes('No rule files found'))).toBe(true);
    await persistAllFiles(db);
    expect(await readFile(globalSetFile('restored'), 'utf8')).toContain('Restored');
  });

  test('rejects a .yml file instead of silently renaming it', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    await mkdir(globalRulesDirectory(), { recursive: true });
    const yml = path.join(globalRulesDirectory(), 'engineering.yml');
    await writeFile(yml, 'version: 1\nname: Engineering\nrules: []\n', 'utf8');
    const synced = await syncFiles(db);
    expect(synced.errors.some((error) => error.file === yml)).toBe(true);
    expect(await readFile(yml, 'utf8')).toContain('Engineering');
  });


  test('a global set missing from disk drops out of every project and returns with its file', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    const base = store.createRuleSet(db, { name: 'Base', now: 2 });
    store.createRule(db, { ruleSetId: base.id, type: 'required', text: 'Back again', now: 3 });
    store.createRuleSet(db, { name: 'Other', now: 4 });
    await persistAllFiles(db);

    await rm(globalSetFile(base.id));
    let synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(store.listRuleSets(db).some((set) => set.id === base.id)).toBe(false);
    expect(readProjectComposition(db, 'p1')?.flatMap((set) => set.rules)).toEqual([]);

    await writeFile(globalSetFile(base.id), 'version: 1\nname: Base\nrules:\n  - type: required\n    text: Back again\n', 'utf8');
    synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);
    expect(readProjectComposition(db, 'p1')?.flatMap((set) => set.rules.map((rule) => rule.text))).toEqual(['Back again']);
  });

  test('a set agent is written as a scalar or a list and omitted for every agent', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.createRuleSet(db, { name: 'Plain', now: 1 });
    store.createRuleSet(db, { name: 'Scalar', agent: ['plan'], now: 2 });
    store.createRuleSet(db, { name: 'Several', agent: ['plan', 'build'], now: 3 });
    for (const id of ['plain', 'scalar', 'several']) {
      store.createRule(db, { ruleSetId: id, type: 'required', text: `Rule in ${id}`, now: 4 });
    }

    expect(await persistAllFiles(db)).toEqual([]);
    expect(await readFile(globalSetFile('plain'), 'utf8')).not.toContain('agent:');
    expect(await readFile(globalSetFile('scalar'), 'utf8')).toContain('agent: plan\n');
    expect(await readFile(globalSetFile('several'), 'utf8')).toContain('agent:\n  - plan\n  - build\n');
  });

  test('a cached private set keeps its agent while its project directory is missing', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    const set = store.createRuleSet(db, { name: 'Private', projectId: 'p1', agent: ['plan'], now: 2 });
    store.createRule(db, { ruleSetId: set.id, type: 'required', text: 'Scoped rule', now: 3 });
    const global = store.createRuleSet(db, { name: 'Global', now: 4 });
    store.createRule(db, { ruleSetId: global.id, type: 'required', text: 'Keeps the sync running', now: 5 });
    await persistAllFiles(db);
    await rm(project, { recursive: true, force: true });

    expect((await syncFiles(db)).errors).toEqual([]);
    expect(store.getRuleSet(db, set.id)?.agent).toBe('plan');
    const touched = await persistAllFiles(db, { projectIds: ['p1'] });
    expect(touched.some((error) => error.message.includes('project directory is missing'))).toBe(true);
    expect(store.getRuleSet(db, set.id)?.agent).toBe('plan');
  });

  test('yaml to database to api to yaml keeps the set agent', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    await mkdir(globalRulesDirectory(), { recursive: true });
    await writeFile(globalSetFile('scoped'), `version: 1
name: Scoped
rules:
  - type: required
    text: One rule
`, 'utf8');
    expect((await syncFiles(db)).errors).toEqual([]);
    const before = store.getRuleSet(db, 'scoped')!;
    expect(before.agent).toBeNull();

    await writeFile(globalSetFile('scoped'), `version: 1
name: Scoped
agent: plan
rules:
  - type: required
    text: One rule
`, 'utf8');
    expect((await syncFiles(db)).errors).toEqual([]);
    const stored = store.getRuleSet(db, 'scoped')!;
    expect(stored.id).toBe(before.id);
    expect(stored.agent).toBe('plan');

    const api = toApiRuleSet(db, stored, null);
    expect(api.agent).toEqual(['plan']);
    expect(api.rules.map((rule) => rule.text)).toEqual(['One rule']);

    store.updateRuleSet(db, stored.id, { name: api.name, description: api.description, agent: api.agent });
    expect(await persistAllFiles(db)).toEqual([]);
    const text = await readFile(globalSetFile('scoped'), 'utf8');
    expect(text).toContain('agent: plan\n');
    expect(text).toContain('text: One rule');
  });

  test('a rule-level agent is read and overrides the set', async () => {
    const { project, data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    store.upsertProject(db, { id: 'p1', name: 'Demo', rootDirectory: project, now: 1 });
    await mkdir(globalRulesDirectory(), { recursive: true });
    const file = globalSetFile('override');
    await writeFile(file, `version: 1
name: Override
agent: build
rules:
  - type: required
    text: Plan reads this
    agent: plan
  - type: required
    text: The set agents read this
`, 'utf8');
    const synced = await syncFiles(db);
    expect(synced.errors).toEqual([]);

    const rules = store.listRules(db, 'override');
    expect(rules.map((rule) => [rule.text, agentList(rule.agent)])).toEqual([
      ['Plan reads this', ['plan']],
      ['The set agents read this', []],
    ]);

    const partition = composePartition(readProjectComposition(db, 'p1')!);
    expect(partition.byAgent.get('plan')!.text).toContain('Plan reads this');
    expect(partition.byAgent.get('plan')!.text).not.toContain('The set agents read this');
    expect(partition.byAgent.get('build')!.text).toContain('The set agents read this');
    expect(partition.byAgent.get('build')!.text).not.toContain('Plan reads this');
    expect(partition.all.text).toBe('');
  });

  test('yaml to database to api to yaml keeps a rule agent', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    await mkdir(globalRulesDirectory(), { recursive: true });
    await writeFile(globalSetFile('scoped-rule'), `version: 1
name: Scoped rule
rules:
  - type: required
    text: One rule
    agent:
      - plan
      - build
`, 'utf8');
    expect((await syncFiles(db)).errors).toEqual([]);

    const stored = store.getRuleSet(db, 'scoped-rule')!;
    expect(stored.agent).toBeNull();
    const api = toApiRuleSet(db, stored, null);
    expect(api.agent).toEqual([]);
    expect(api.rules.map((rule) => rule.agent)).toEqual([['plan', 'build']]);
    expect(api.rules[0].text).toBe('One rule');

    store.updateRule(db, api.rules[0].id, { agent: api.rules[0].agent });
    expect(await persistAllFiles(db)).toEqual([]);
    const text = await readFile(globalSetFile('scoped-rule'), 'utf8');
    expect(text).toContain('text: One rule');
    expect(text).toContain('agent:');
    expect(text).toContain('      - plan');
    expect(text).toContain('      - build');
    expect(store.listRules(db, 'scoped-rule').map((rule) => rule.agent)).toEqual(['plan,build']);
  });

  test('a rule whose only change is its agent gets a new id', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    const set = store.createRuleSet(db, { name: 'Stable', now: 1 });
    const rule = store.createRule(db, { ruleSetId: set.id, type: 'required', text: 'Stable rule', now: 2 });
    expect(rule.agent).toBeNull();
    await persistAllFiles(db);
    const file = globalSetFile('stable');

    await writeFile(file, `${await readFile(file, 'utf8')}    agent: plan
`, 'utf8');
    expect((await syncFiles(db)).errors).toEqual([]);
    const scoped = store.listRules(db, 'stable');
    expect(scoped.map((item) => [item.text, item.agent])).toEqual([['Stable rule', 'plan']]);
    expect(scoped[0].id).not.toBe(rule.id);

    await writeFile(file, `${(await readFile(file, 'utf8')).replace('agent: plan', 'agent: build')}`, 'utf8');
    expect((await syncFiles(db)).errors).toEqual([]);
    const rescoped = store.listRules(db, 'stable');
    expect(rescoped.map((item) => item.agent)).toEqual(['build']);
    expect(rescoped[0].id).not.toBe(scoped[0].id);
  });

  test('an agent that is not a plain name is refused with the file reported', async () => {
    const { data } = rootsState;
    const db = openDatabase(path.join(data, 'rules.db'));
    await mkdir(globalRulesDirectory(), { recursive: true });
    for (const [index, agent] of ['5', 'bad agent', '[plan, 7]'].entries()) {
      await writeFile(globalSetFile(`bad${index}`), `version: 1
name: Bad ${index}
agent: ${agent}
rules:
  - type: required
    text: Some rule
`, 'utf8');
    }
    const synced = await syncFiles(db);
    expect(synced.changed).toBe(false);
    expect(synced.errors.map((error) => path.basename(error.file))).toEqual(['bad0.yaml', 'bad1.yaml', 'bad2.yaml']);
    expect(synced.errors.every((error) => error.message.includes('agent'))).toBe(true);
    expect(store.listRuleSets(db)).toEqual([]);
  });
});
