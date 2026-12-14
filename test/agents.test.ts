import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listAgents, opencodeConfigDirectory } from '../service/agents.ts';
import { createRuleSet, openDatabase } from '../service/db.ts';

const roots: string[] = [];
let base: string;
let configDir: string;

const temp = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rules-agents-'));
  roots.push(directory);
  return directory;
};

const writeConfig = async (file: string, body: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
};

const names = (agents: Awaited<ReturnType<typeof listAgents>>): string[] => agents.map((agent) => agent.name);

beforeEach(async () => {
  base = await temp();
  configDir = path.join(base, 'config');
  process.env.OPENCODE_CONFIG_DIR = configDir;
});

afterAll(async () => {
  delete process.env.OPENCODE_CONFIG_DIR;
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

const openDb = () => openDatabase(path.join(base, 'rules.sqlite'));

describe('listAgents', () => {
  test('always answers with the four built-ins, in order', async () => {
    const agents = await listAgents(openDb());
    expect(names(agents)).toEqual(['build', 'explore', 'general', 'plan']);
    expect(agents.map((agent) => agent.mode)).toEqual(['primary', 'subagent', 'subagent', 'primary']);
    expect(agents.every((agent) => agent.source === 'builtin')).toBe(true);
  });

  test('reads agent and mode markdown from the global config directory', async () => {
    await writeConfig(path.join(configDir, 'agent', 'foo.md'), '---\ndescription: foo\n---\n');
    await writeConfig(path.join(configDir, 'mode', 'bar.md'), '# bar\n');
    const agents = await listAgents(openDb());
    const foo = agents.find((agent) => agent.name === 'foo');
    const bar = agents.find((agent) => agent.name === 'bar');
    expect(foo?.source).toBe('user');
    expect(foo?.mode).toBe('subagent');
    expect(bar?.source).toBe('user');
    expect(bar?.mode).toBe('primary');
  });

  test('reads the native agents map and excludes a disabled entry', async () => {
    await writeConfig(path.join(configDir, 'opencode.json'), JSON.stringify({
      agents: { qux: {}, off: { disabled: true } },
    }));
    const agents = await listAgents(openDb());
    expect(names(agents)).toContain('qux');
    expect(names(agents)).not.toContain('off');
    expect(agents.find((agent) => agent.name === 'qux')?.source).toBe('user');
  });

  test('parses opencode.jsonc with comments', async () => {
    await writeConfig(path.join(configDir, 'opencode.jsonc'), [
      '{',
      '  // the legacy shape still counts',
      '  "agent": {',
      '    "legacy": { "mode": "primary" }, /* inline */',
      '    "hidden-one": { "hidden": true }',
      '  }',
      '}',
    ].join('\n'));
    const agents = await listAgents(openDb());
    expect(agents.find((agent) => agent.name === 'legacy')?.mode).toBe('primary');
    expect(agents.find((agent) => agent.name === 'hidden-one')?.hidden).toBe(true);
  });

  test('a malformed opencode.json does not fail the route', async () => {
    await writeConfig(path.join(configDir, 'opencode.json'), '{ not json');
    const agents = await listAgents(openDb());
    expect(names(agents)).toEqual(['build', 'explore', 'general', 'plan']);
  });

  test('a name only a set uses still appears, as used', async () => {
    const db = openDb();
    createRuleSet(db, { name: 'Scoped', agent: ['only-in-a-set'] });
    const agents = await listAgents(db);
    expect(agents.find((agent) => agent.name === 'only-in-a-set')?.source).toBe('used');
  });

  test('a missing config directory still returns the built-ins', async () => {
    process.env.OPENCODE_CONFIG_DIR = path.join(base, 'does-not-exist');
    expect(opencodeConfigDirectory()).toBe(path.join(base, 'does-not-exist'));
    const agents = await listAgents(openDb(), { rootDirectory: path.join(base, 'no-project') });
    expect(names(agents)).toEqual(['build', 'explore', 'general', 'plan']);
  });

  test('reads project agents from the root and its .opencode directory', async () => {
    const project = path.join(base, 'project');
    await writeConfig(path.join(project, 'agent', 'root-agent.md'), '');
    await writeConfig(path.join(project, '.opencode', 'agents', 'nested.md'), '');
    const agents = await listAgents(openDb(), { rootDirectory: project });
    expect(agents.find((agent) => agent.name === 'root-agent')?.source).toBe('project');
    expect(agents.find((agent) => agent.name === 'nested')?.source).toBe('project');
  });

  test('keeps the earliest source for a duplicated name', async () => {
    await writeConfig(path.join(configDir, 'agent', 'build.md'), '');
    const db = openDb();
    createRuleSet(db, { name: 'Scoped', agent: ['build'] });
    const agents = await listAgents(db);
    expect(agents.find((agent) => agent.name === 'build')?.source).toBe('builtin');
  });
});
