// The plugin's half of the contract in `service/inject.ts`: only a session
// running as the named agent reads the agent-scoped text, and only for the
// deepest project directory that covers its own.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../plugin/index.js';

type Part = { type: 'text'; text: string };
type Handler = (event: { agent?: string; system: Part[] }) => void;

type FakeContext = {
  location: { directory: string; project: { id: string; directory: string; canonical: string } };
  session: { hook: (kind: string, handler: Handler) => Promise<{ dispose: () => Promise<void> }> };
};

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-plugin-'));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Keep the payload out of the checkout: it is an installed file, not a test artefact. */
let payloadFile: string;
beforeEach(() => {
  payloadFile = path.join(tempDir(), 'rules.json');
  process.env.OPENCHAMBER_RULES_PLUGIN_FILE = payloadFile;
});

const writePayload = (file: string, payload: unknown): void => {
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
};

const contextFor = (directory: string): { context: FakeContext; hooks: Array<{ kind: string; handler: Handler }> } => {
  const hooks: Array<{ kind: string; handler: Handler }> = [];
  return {
    hooks,
    context: {
      location: { directory, project: { id: 'p', directory, canonical: directory } },
      session: {
        hook: async (kind, handler) => {
          hooks.push({ kind, handler });
          return { dispose: async () => {} };
        },
      },
    },
  };
};

const install = async (directory: string): Promise<Handler> => {
  const { context, hooks } = contextFor(directory);
  await plugin.setup(context as never);
  expect(hooks).toHaveLength(1);
  expect(hooks[0].kind).toBe('context');
  return hooks[0].handler;
};

const request = (agent?: string): { agent?: string; system: Part[] } => ({
  agent,
  system: [{ type: 'text', text: 'base' }],
});

describe('agent context plugin', () => {
  test('registers only the context hook and appends for the matching agent', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'global build', plan: 'global plan' } });
    const handler = await install(tempDir());

    const event = request('build');
    handler(event);
    expect(event.system).toEqual([
      { type: 'text', text: 'base' },
      { type: 'text', text: 'global build' },
    ]);
  });

  test('a different agent and an absent agent append nothing', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'global build' } });
    const handler = await install(tempDir());

    const other = request('plan');
    handler(other);
    expect(other.system).toHaveLength(1);

    const missing = request();
    handler(missing);
    expect(missing.system).toHaveLength(1);
  });

  test('merges every matching directory key, shallow to deep, after `*`', async () => {
    const root = tempDir();
    const sub = path.join(root, 'sub');
    const deeper = path.join(sub, 'deeper');
    const other = path.join(root, 'other');
    writePayload(payloadFile, {
      version: 1,
      '*': { build: 'ALL' },
      [root]: { build: 'ROOT' },
      [sub]: { build: 'SUB' },
    });

    const nested = request('build');
    await install(deeper).then((handler) => handler(nested));
    expect(nested.system[1]?.text).toBe('ALL\n\nROOT\n\nSUB');

    const sibling = request('build');
    await install(other).then((handler) => handler(sibling));
    expect(sibling.system[1]?.text).toBe('ALL\n\nROOT');
  });

  test('a nested project root receives the outer key text for its agent', async () => {
    writePayload(payloadFile, {
      version: 1,
      '*': { build: 'ALL' },
      '/p': { build: 'OUTER' },
      '/p/inner': { plan: 'INNER PLAN' },
    });
    const handler = await install('/p/inner/deep');

    const build = request('build');
    handler(build);
    expect(build.system[1]?.text).toBe('ALL\n\nOUTER');

    const plan = request('plan');
    handler(plan);
    expect(plan.system[1]?.text).toBe('INNER PLAN');
  });

  test('a directory key never matches a sibling with a shared prefix', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'ALL' }, '/p': { build: 'LEFT' } });
    const handler = await install('/p2/other');

    const event = request('build');
    handler(event);
    expect(event.system[1]?.text).toBe('ALL');
  });

  test('without a matching directory key only `*` is appended', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'ALL' }, '/p': { build: 'ROOT' } });
    const handler = await install(tempDir());

    const event = request('build');
    handler(event);
    expect(event.system[1]?.text).toBe('ALL');
  });

  test('a missing payload is a silent no-op', async () => {
    const handler = await install(tempDir());
    const event = request('build');
    expect(() => handler(event)).not.toThrow();
    expect(event.system).toHaveLength(1);
  });

  test('malformed JSON is a silent no-op', async () => {
    writeFileSync(payloadFile, '{ "version": 1, ', 'utf8');
    const handler = await install(tempDir());
    const event = request('build');
    expect(() => handler(event)).not.toThrow();
    expect(event.system).toHaveLength(1);
  });

  test('a payload from a future version is a silent no-op', async () => {
    writePayload(payloadFile, { version: 99, '*': { build: 'FUTURE' } });
    const handler = await install(tempDir());
    const event = request('build');
    expect(() => handler(event)).not.toThrow();
    expect(event.system).toHaveLength(1);
  });

  test('an unknown agent appends nothing', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'global build' } });
    const handler = await install(tempDir());
    const event = request('review');
    handler(event);
    expect(event.system).toHaveLength(1);
  });

  test('re-reads the payload after the file changes', async () => {
    writePayload(payloadFile, { version: 1, '*': { build: 'first' } });
    const handler = await install(tempDir());

    const before = request('build');
    handler(before);
    expect(before.system[1]?.text).toBe('first');

    writePayload(payloadFile, { version: 1, '*': { build: 'second' } });
    const later = new Date(Date.now() + 2_000);
    utimesSync(payloadFile, later, later);

    const after = request('build');
    handler(after);
    expect(after.system[1]?.text).toBe('second');
  });
});
