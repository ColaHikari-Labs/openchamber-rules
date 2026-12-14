import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRule,
  createRuleSet,
  getInjection,
  getRule,
  saveInjection,
  updateRule,
  upsertDirectory,
  upsertProject,
} from '../service/db.ts';
import { openDatabase } from '../service/db.ts';
import { previewProject, projectTargets, readBootstrap, resolveCreatedSession, syncWorkspace } from '../service/model.ts';
import {
  buildRulesPayload,
  injectAll,
  injectProject,
  injectProjects,
  rulesJsonFile,
  writeRulesPayload,
  type InstructionsHost,
} from '../service/inject.ts';

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-test-'));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const pluginFile = (): string => {
  const dir = tempDir();
  const file = path.join(dir, 'rules.json');
  process.env.OPENCHAMBER_RULES_PLUGIN_FILE = file;
  return file;
};

/** Keep the plugin payload out of the checkout: it is an installed file, not a test artefact. */
let payloadFile: string;
beforeEach(() => {
  payloadFile = pluginFile();
});

const fakeHost = () => {
  const calls: Array<{ directory: string; text: string }> = [];
  const host: InstructionsHost = {
    setInstructions: async (directory, text) => {
      calls.push({ directory, text });
      return { saved: true };
    },
  };
  return { host, calls };
};

describe('injection', () => {
  test('writes once, skips an unchanged hash, and clears when the last rule goes', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    const rule = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    const { host, calls } = fakeHost();

    await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(1);
    expect(calls[0].directory).toBe(root);
    expect(calls[0].text).toContain('Run tests');
    expect(getInjection(db, root)?.chars).toBeGreaterThan(0);

    await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(1);

    db.run('UPDATE rules SET enabled = 0 WHERE id = ?', [rule.id]);
    await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toBe('');
    expect(getInjection(db, root)).toBeNull();
  });

  test('refreshes the dropped list when only a dropped rule changed', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: set.id, type: 'required', text: 'Kept ' + 'k'.repeat(2000), now: 3 });
    const dropped = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Dropped ' + 'd'.repeat(2000), now: 4 });
    const { host, calls } = fakeHost();

    await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(1);
    expect(getInjection(db, root)?.dropped).toContain('Dropped');

    db.run('UPDATE rules SET text = ? WHERE id = ?', ['Renamed ' + 'd'.repeat(1990), dropped.id]);
    const report = await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(1);
    expect(report?.directories[0].changed).toBe(false);
    expect(getInjection(db, root)?.dropped).toContain('Renamed');
    expect(getInjection(db, root)?.dropped).not.toContain('Dropped');
  });

  test('one global set reaches every project', async () => {
    const db = openDatabase(':memory:');
    const first = tempDir();
    const second = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: first, now: 1 });
    upsertProject(db, { id: 'p2', name: 'Two', rootDirectory: second, now: 1 });
    upsertDirectory(db, first, 'p1', 'root', 1);
    upsertDirectory(db, second, 'p2', 'root', 1);
    const set = createRuleSet(db, { name: 'Shared', now: 2 });
    const rule = createRule(db, { ruleSetId: set.id, type: 'required', text: 'Shared rule', now: 3 });
    const { host, calls } = fakeHost();

    await injectProjects(db, host, ['p1', 'p2']);
    expect(calls.map((call) => call.directory).sort()).toEqual([first, second].sort());
    expect(calls.every((call) => call.text.includes('Shared rule'))).toBe(true);

    db.run('UPDATE rules SET text = ? WHERE id = ?', ['Updated rule', rule.id]);
    await injectProjects(db, host, ['p1', 'p2']);
    expect(calls.slice(2)).toHaveLength(2);
    expect(calls.slice(2).every((call) => call.text.includes('Updated rule'))).toBe(true);
  });

  test('a forced rewrite writes even when the text is unchanged', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    const { host, calls } = fakeHost();

    await injectProject(db, host, 'p1');
    await injectProject(db, host, 'p1');
    expect(calls).toHaveLength(1);

    await injectProject(db, host, 'p1', Date.now(), { force: true });
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toBe(calls[0].text);
  });

  test('a worktree inside the project root reads the root copy only', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    const nested = path.join(root, '.worktrees', 'one');
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    upsertDirectory(db, nested, 'p1', 'worktree', 1);
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    const { host, calls } = fakeHost();

    expect(projectTargets(db, 'p1')).toEqual([root]);
    await injectProject(db, host, 'p1');
    expect(calls.map((call) => call.directory)).toEqual([root]);

    saveInjection(db, nested, { textHash: 'old', text: 'old copy', dropped: '[]', chars: 8, now: 4 });
    await injectProject(db, host, 'p1');
    expect(calls.at(-1)).toEqual({ directory: nested, text: '' });
    expect(getInjection(db, nested)).toBeNull();
  });

  test('a worktree root gets its own copy', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    const worktree = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    upsertDirectory(db, worktree, 'p1', 'worktree', 1);
    const set = createRuleSet(db, { name: 'Private', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: set.id, type: 'required', text: 'Run tests', now: 3 });
    const { host, calls } = fakeHost();
    await injectProject(db, host, 'p1');
    expect(calls.map((call) => call.directory).sort()).toEqual([root, worktree].sort());
  });

  test('an agent-scoped set stays out of the instructions channel', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const plain = createRuleSet(db, { name: 'Plain', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: plain.id, type: 'required', text: 'Every agent reads this', now: 3 });
    const scoped = createRuleSet(db, { name: 'Scoped', projectId: 'p1', agent: ['plan'], now: 4 });
    createRule(db, { ruleSetId: scoped.id, type: 'required', text: 'Only plan reads this', now: 5 });
    const { host, calls } = fakeHost();

    const report = await injectProject(db, host, 'p1');
    expect(calls[0].text).toContain('Every agent reads this');
    expect(calls[0].text).not.toContain('Only plan reads this');
    expect(report?.chars).toBe(calls[0].text.length);
    expect(previewProject(db, 'p1')?.text).not.toContain('Only plan reads this');
  });

  test('a rule-level agent overrides its set in the preview and the payload', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const scoped = createRuleSet(db, { name: 'Scoped', projectId: 'p1', agent: ['build'], now: 2 });
    createRule(db, { ruleSetId: scoped.id, type: 'required', text: 'The set agents read this', now: 3 });
    createRule(db, { ruleSetId: scoped.id, type: 'required', text: 'Only plan reads this', agent: ['plan'], now: 4 });
    const { host, calls } = fakeHost();

    await injectProject(db, host, 'p1');
    // Neither rule reaches every agent, so the instructions channel stays empty
    // and the plugin payload carries both texts.
    expect(calls).toHaveLength(0);

    const preview = previewProject(db, 'p1')!;
    expect(preview.text).toBe('');
    expect(preview.agents.map((entry) => entry.agent)).toEqual(['build', 'plan']);
    const build = preview.agents.find((entry) => entry.agent === 'build')!;
    const plan = preview.agents.find((entry) => entry.agent === 'plan')!;
    expect(build.text).toContain('The set agents read this');
    expect(build.text).not.toContain('Only plan reads this');
    expect(plan.text).toContain('Only plan reads this');
    expect(plan.text).not.toContain('The set agents read this');

    const payload = JSON.parse(readFileSync(payloadFile, 'utf8'));
    expect(payload[root].plan).toContain('Only plan reads this');
    expect(payload[root].plan).not.toContain('The set agents read this');
    expect(payload[root].build).toContain('The set agents read this');
    expect(payload[root].build).not.toContain('Only plan reads this');
  });

  test('a rule-level agent leaves an unscoped set and appears only in its own text', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const plain = createRuleSet(db, { name: 'Plain', now: 2 });
    createRule(db, { ruleSetId: plain.id, type: 'required', text: 'Every agent reads this', now: 3 });
    createRule(db, { ruleSetId: plain.id, type: 'required', text: 'Only plan reads this', agent: ['plan'], now: 4 });
    const { host, calls } = fakeHost();

    await injectProject(db, host, 'p1');
    expect(calls[0].text).toContain('Every agent reads this');
    expect(calls[0].text).not.toContain('Only plan reads this');
    expect(previewProject(db, 'p1')?.text).not.toContain('Only plan reads this');
    const plan = previewProject(db, 'p1')!.agents.find((entry) => entry.agent === 'plan')!;
    expect(plan.text).toContain('Only plan reads this');
    expect(plan.text).not.toContain('Every agent reads this');

    const payload = JSON.parse(readFileSync(payloadFile, 'utf8'));
    expect(payload['*'].plan).toContain('Only plan reads this');
    expect(payload['*'].plan).not.toContain('Every agent reads this');
    expect(Object.keys(payload['*'])).toEqual(['plan']);
  });

  test('clearing a rule-level agent puts the rule back under its set', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const scoped = createRuleSet(db, { name: 'Scoped', projectId: 'p1', agent: ['build'], now: 2 });
    const rule = createRule(db, {
      ruleSetId: scoped.id,
      type: 'required',
      text: 'Follow the set',
      agent: ['plan'],
      now: 3,
    });

    const before = previewProject(db, 'p1')!;
    expect(before.agents.map((entry) => entry.agent)).toEqual(['build', 'plan']);
    expect(before.agents.find((entry) => entry.agent === 'build')!.text).not.toContain('Follow the set');

    // `[]` is the wire form of "no override": PATCH hands it to
    // store.updateRule, which stores NULL, the same as never having one.
    const cleared = updateRule(db, rule.id, { agent: [], now: 4 })!;
    expect(cleared.agent).toBeNull();
    expect(getRule(db, rule.id)!.agent).toBeNull();

    const after = previewProject(db, 'p1')!;
    expect(after.agents.map((entry) => entry.agent)).toEqual(['build']);
    expect(after.agents[0].text).toContain('Follow the set');
    expect(after.text).toBe('');
  });

  test('the preview reports each agent text and its own budget drops', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const plain = createRuleSet(db, { name: 'Plain', projectId: 'p1', now: 2 });
    createRule(db, { ruleSetId: plain.id, type: 'required', text: 'Every agent reads this', now: 3 });
    const build = createRuleSet(db, { name: 'Build', projectId: 'p1', agent: ['build'], now: 4 });
    createRule(db, { ruleSetId: build.id, type: 'required', text: 'Only build reads this', now: 5 });
    const plan = createRuleSet(db, { name: 'Plan', projectId: 'p1', agent: ['plan'], now: 6 });
    createRule(db, { ruleSetId: plan.id, type: 'required', text: 'Plan ' + 'p'.repeat(5000), now: 7 });

    const preview = previewProject(db, 'p1')!;
    expect(preview.text).toContain('Every agent reads this');
    expect(preview.text).not.toContain('Only build reads this');
    expect(preview.dropped).toHaveLength(0);
    expect(preview.agents.map((entry) => entry.agent)).toEqual(['build', 'plan']);

    const buildText = preview.agents.find((entry) => entry.agent === 'build')!;
    expect(buildText.text).toContain('Only build reads this');
    expect(buildText.text).not.toContain('Every agent reads this');
    expect(buildText.dropped).toHaveLength(0);

    const planText = preview.agents.find((entry) => entry.agent === 'plan')!;
    expect(planText.text).toBe('');
    expect(planText.kept).toBe(0);
    expect(planText.dropped).toHaveLength(1);
    expect(planText.dropped[0].text.startsWith('Plan ')).toBe(true);
  });

  test('an agent named in a global and a private set matches the delivered text, global part first', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const shared = createRuleSet(db, { name: 'Shared', agent: ['plan'], now: 2 });
    createRule(db, { ruleSetId: shared.id, type: 'required', text: 'Global plan rule', now: 3 });
    const oversized = createRule(db, {
      ruleSetId: shared.id,
      type: 'required',
      text: 'Oversized ' + 'x'.repeat(5000),
      now: 4,
    });
    const own = createRuleSet(db, { name: 'Own', projectId: 'p1', agent: ['plan'], now: 5 });
    createRule(db, { ruleSetId: own.id, type: 'required', text: 'Private plan rule', now: 6 });
    const { host } = fakeHost();

    await injectProject(db, host, 'p1');
    // What the plugin delivers: `*` first, then the project directory, blank-line separated.
    const payload = JSON.parse(readFileSync(payloadFile, 'utf8'));
    const delivered = [payload['*']?.plan, payload[root]?.plan]
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .join('\n\n');
    const preview = previewProject(db, 'p1')!.agents.find((entry) => entry.agent === 'plan')!;

    expect(preview.text).toBe(delivered);
    expect(preview.chars).toBe(delivered.length);
    expect(preview.text.indexOf('Global plan rule')).toBeLessThan(preview.text.indexOf('Private plan rule'));
    expect(preview.kept).toBe(2);
    // The oversized global rule is reported although the project part still delivers text.
    expect(payload['*'].plan).toContain('Global plan rule');
    expect(payload['*'].plan).not.toContain('Oversized');
    expect(payload[root].plan).toContain('Private plan rule');
    expect(preview.dropped.map((entry) => entry.ruleId)).toEqual([oversized.id]);
    expect(preview.dropped[0].ruleSetName).toBe('Shared');
    expect(preview.parts?.map((part) => part.scope)).toEqual(['global', 'private']);
  });

  test('the plugin payload keeps global agent sets apart from project private ones', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    const other = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertProject(db, { id: 'p2', name: 'Two', rootDirectory: other, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    upsertDirectory(db, other, 'p2', 'root', 1);
    const shared = createRuleSet(db, { name: 'Shared', agent: ['plan'], now: 2 });
    createRule(db, { ruleSetId: shared.id, type: 'required', text: 'Global plan rule', now: 3 });
    const plain = createRuleSet(db, { name: 'Plain', now: 4 });
    createRule(db, { ruleSetId: plain.id, type: 'required', text: 'Global plain rule', now: 5 });
    const own = createRuleSet(db, { name: 'Own', projectId: 'p1', agent: ['plan'], now: 6 });
    createRule(db, { ruleSetId: own.id, type: 'required', text: 'Private plan rule', now: 7 });
    const ownBuild = createRuleSet(db, { name: 'Own build', projectId: 'p1', agent: ['build'], now: 8 });
    createRule(db, { ruleSetId: ownBuild.id, type: 'required', text: 'Private build rule', now: 9 });
    const { host } = fakeHost();

    await injectProject(db, host, 'p1');
    const payload = JSON.parse(readFileSync(payloadFile, 'utf8'));
    expect(payload.version).toBe(1);
    expect(Object.keys(payload['*'])).toEqual(['plan']);
    expect(payload['*'].plan).toContain('Global plan rule');
    expect(payload['*'].plan).not.toContain('Global plain rule');
    expect(payload['*'].plan).not.toContain('Private plan rule');
    expect(Object.keys(payload[root]).sort()).toEqual(['build', 'plan']);
    expect(payload[root].plan).toContain('Private plan rule');
    expect(payload[root].plan).not.toContain('Global plan rule');
    expect(payload[root].build).toContain('Private build rule');
    expect(payload[other]).toBeUndefined();
    expect(buildRulesPayload(db)[root].build).toContain('Private build rule');
  });

  test('the payload is replaced atomically and an unchanged one is not rewritten', async () => {
    const first = { version: 1 as const, '*': { plan: 'Plan text' } };
    expect(await writeRulesPayload(payloadFile, first)).toBe(true);
    const written = readFileSync(payloadFile, 'utf8');
    expect(await writeRulesPayload(payloadFile, first)).toBe(false);
    expect(readFileSync(payloadFile, 'utf8')).toBe(written);
    expect(readdirSync(path.dirname(payloadFile))).toEqual(['rules.json']);

    const second = { version: 1 as const, '*': { plan: 'New plan text' } };
    expect(await writeRulesPayload(payloadFile, second)).toBe(true);
    expect(JSON.parse(readFileSync(payloadFile, 'utf8'))['*'].plan).toBe('New plan text');
    expect(rulesJsonFile()).toBe(payloadFile);
  });

  test('the stored text matches the preview byte for byte', async () => {    const db = openDatabase(':memory:');
    const root = tempDir();
    upsertProject(db, { id: 'p1', name: 'One', rootDirectory: root, now: 1 });
    upsertDirectory(db, root, 'p1', 'root', 1);
    const global = createRuleSet(db, { name: 'Global', now: 2 });
    createRule(db, { ruleSetId: global.id, type: 'preferred', text: 'Prefer small functions', now: 3 });
    const { host, calls } = fakeHost();
    await injectProject(db, host, 'p1');
    expect(calls[0].text).toBe(previewProject(db, 'p1')!.text);
  });
});

describe('workspace synchronisation', () => {
  test('records the root and worktrees, and prunes a worktree that left the disk', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    const worktree = tempDir();
    const gone = tempDir();
    const first = await syncWorkspace(db, [{
      id: 'p1',
      name: 'One',
      directory: root,
      worktrees: [{ directory: root }, { directory: worktree }, { directory: gone }],
    }]);
    expect(first.projects).toEqual(['p1']);
    expect(first.pruned).toEqual([]);
    rmSync(gone, { recursive: true, force: true });
    const second = await syncWorkspace(db, [{
      id: 'p1',
      name: 'One',
      directory: root,
      worktrees: [{ directory: worktree }],
    }]);
    expect(second.pruned).toContain(gone);
    const directories = db.all<{ directory: string; kind: string }>(
      'SELECT directory, kind FROM project_directories ORDER BY directory',
    );
    expect(directories.sort((a, b) => a.directory.localeCompare(b.directory))).toEqual([
      { directory: root, kind: 'root' },
      { directory: worktree, kind: 'worktree' },
    ].sort((a, b) => a.directory.localeCompare(b.directory)));
  });

  test('a project that moved keeps no old root', async () => {
    const db = openDatabase(':memory:');
    const oldRoot = tempDir();
    const newRoot = tempDir();
    await syncWorkspace(db, [{ id: 'oc', name: 'One', directory: oldRoot }]);
    const synced = await syncWorkspace(db, [{ id: 'oc', name: 'One', directory: newRoot }]);
    expect(synced.projects).toEqual(['oc']);
    expect(synced.pruned).toEqual([oldRoot]);
    expect(db.all('SELECT directory FROM project_directories')).toEqual([{ directory: newRoot }]);
  });

  test('keeps the id already stored for a root, so imported links reconnect', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    await syncWorkspace(db, [{ id: 'imported', name: 'One', directory: root }]);
    await syncWorkspace(db, [{ id: 'from-openchamber', name: 'One', directory: root }]);
    expect(db.all('SELECT id FROM projects')).toEqual([{ id: 'imported' }]);
  });
});

describe('a session created outside the known directories', () => {
  test('a known root is known, a subdirectory is nested, an unrelated path is unknown', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    await syncWorkspace(db, [{ id: 'p1', name: 'One', directory: root }]);
    expect(await resolveCreatedSession(db, root)).toMatchObject({ action: 'known', projectId: 'p1' });
    expect(await resolveCreatedSession(db, path.join(root, 'packages', 'ui'))).toMatchObject({ action: 'nested', projectId: 'p1' });
    expect(await resolveCreatedSession(db, os.tmpdir())).toMatchObject({ action: 'unknown' });
    expect(await resolveCreatedSession(db, null)).toMatchObject({ action: 'no-directory' });
  });

  test('an unknown worktree is matched through the git common directory', async () => {
    const db = openDatabase(':memory:');
    const base = tempDir();
    const repo = path.join(base, 'repo');
    const worktree = path.join(base, 'feature');
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: repo,
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    });
    execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
    git('commit', '--allow-empty', '-m', 'init');
    execFileSync('git', ['-C', repo, 'worktree', 'add', worktree], { stdio: 'ignore' });

    await syncWorkspace(db, [{ id: 'p1', name: 'Repo', directory: repo }]);
    expect(await resolveCreatedSession(db, worktree)).toMatchObject({ action: 'worktree', projectId: 'p1' });
    const row = db.get<{ kind: string }>('SELECT kind FROM project_directories WHERE directory = ?', [worktree]);
    expect(row?.kind).toBe('worktree');
  });
});

describe('bootstrap and export', () => {
  const seed = async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    await syncWorkspace(db, [{ id: 'p1', name: 'One', directory: root }]);
    const global = createRuleSet(db, { name: 'Global', now: 2 });
    createRule(db, { ruleSetId: global.id, type: 'required', text: 'Run tests', now: 3 });
    const other = createRuleSet(db, { name: 'Other private', projectId: 'p1', now: 4 });
    createRule(db, { ruleSetId: other.id, type: 'required', text: 'Never commit secrets', now: 5 });
    return { db, root, global, other };
  };

  test('the bootstrap hides another project private set and keeps the current one', async () => {
    const { db, root } = await seed();
    const state = readBootstrap(db, { directory: root });
    expect(state.currentProject?.id).toBe('p1');
    expect(state.sets.map((set) => set.name).sort()).toEqual(['Global', 'Other private']);
    expect(state.preview?.text).toContain('Never commit secrets');
    const other = tempDir();
    await syncWorkspace(db, [{ id: 'p2', name: 'Two', directory: other }]);
    const second = readBootstrap(db, { directory: other });
    expect(second.sets.map((set) => set.name)).toEqual(['Global']);
    expect(second.sets.some((set) => set.scope === 'private')).toBe(false);
  });

  test('several private sets compose in their stored order before the global sets', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    await syncWorkspace(db, [{ id: 'p1', name: 'One', directory: root }]);
    const first = createRuleSet(db, { name: 'Zeta', projectId: 'p1', now: 2 });
    const second = createRuleSet(db, { name: 'Alpha', projectId: 'p1', now: 3 });
    createRule(db, { ruleSetId: first.id, type: 'required', text: 'First private rule', now: 4 });
    createRule(db, { ruleSetId: second.id, type: 'required', text: 'Second private rule', now: 5 });
    const shared = createRuleSet(db, { name: 'Shared', now: 6 });
    createRule(db, { ruleSetId: shared.id, type: 'required', text: 'Global rule', now: 7 });

    const state = readBootstrap(db, { directory: root });
    expect(state.currentProject?.privateSets.map((set) => set.name)).toEqual(['Zeta', 'Alpha']);
    const text = state.preview?.text ?? '';
    expect(text.indexOf('First private rule')).toBeLessThan(text.indexOf('Second private rule'));
    expect(text.indexOf('Second private rule')).toBeLessThan(text.indexOf('Global rule'));
  });

  test('global sets compose by id, not by the order they were created', async () => {
    const db = openDatabase(':memory:');
    const root = tempDir();
    await syncWorkspace(db, [{ id: 'p1', name: 'One', directory: root }]);
    const zulu = createRuleSet(db, { name: 'Zulu', now: 2 });
    createRule(db, { ruleSetId: zulu.id, type: 'required', text: 'Zulu rule', now: 3 });
    const alpha = createRuleSet(db, { name: 'Alpha', now: 4 });
    createRule(db, { ruleSetId: alpha.id, type: 'required', text: 'Alpha rule', now: 5 });

    const text = readBootstrap(db, { directory: root }).preview?.text ?? '';
    expect(text.indexOf('Alpha rule')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Alpha rule')).toBeLessThan(text.indexOf('Zulu rule'));
  });
});
