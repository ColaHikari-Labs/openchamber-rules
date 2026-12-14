// Delivers the agent-scoped half of the rules. The host's instruction channel
// cannot filter by agent, so this plugin appends the text written for the
// request's agent to the system prompt.
//
// The payload is `<package>/rules.json`, produced by `service/inject.ts`. Every
// failure mode here — no file, bad JSON, a newer payload, an unknown agent — is
// a silent no-op: a throw in this hook would break the user's chat.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The only payload shape this plugin understands. */
const VERSION = 1;

/** `<package>/rules.json`, next to the bundled `service/main.js`. */
const defaultFile = () => fileURLToPath(new URL('../rules.json', import.meta.url));

/** Same override as `rulesJsonFile()` in `service/inject.ts`, read per call. */
const payloadFile = () => process.env.OPENCHAMBER_RULES_PLUGIN_FILE || defaultFile();

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parsed payload, kept until `mtimeMs` or size changes, so a request only stats. */
let cached = null;

const readPayload = (file) => {
  let info;
  try {
    info = statSync(file);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  if (cached && cached.file === file && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.payload;
  }
  let payload = null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (isRecord(parsed) && parsed.version === VERSION) payload = parsed;
  } catch {
    payload = null;
  }
  cached = { file, mtimeMs: info.mtimeMs, size: info.size, payload };
  return payload;
};

/** An absolute directory key, resolved; anything else never matches a session. */
const directoryKey = (key) => {
  if (typeof key !== 'string' || !path.isAbsolute(key)) return null;
  const resolved = path.resolve(key);
  return resolved === path.sep ? resolved : resolved.replace(/[\\/]+$/, '');
};

const isAncestor = (key, directory) => directory === key || directory.startsWith(key + path.sep);

/**
 * Every directory key covering the session, shallowest first. The host's
 * instructions channel joins every ancestor directory, so a nested project
 * root also reads the outer project's text; the plugin resolves the same way.
 */
const matchingEntries = (payload, directory) => {
  if (directory === null) return [];
  const matches = [];
  for (const key of Object.keys(payload)) {
    if (key === '*' || key === 'version') continue;
    const candidate = directoryKey(key);
    if (candidate === null || !isAncestor(candidate, directory)) continue;
    matches.push({ key: candidate, entry: payload[key] });
  }
  // Shallow to deep reads in document order: the outer project first, then the
  // one nested inside it. Two ancestors never share a length.
  matches.sort((a, b) => a.key.length - b.key.length);
  return matches.map((match) => match.entry);
};

/** `*` first, then the matched directories shallow to deep, blank-line separated. */
const textFor = (payload, agent, directory) => {
  if (typeof agent !== 'string' || agent === '') return '';
  const parts = [];
  for (const entry of [payload['*'], ...matchingEntries(payload, directory)]) {
    if (!isRecord(entry)) continue;
    const text = entry[agent];
    if (typeof text === 'string' && text.trim() !== '') parts.push(text);
  }
  return parts.join('\n\n');
};

/** The session's directory, as the location this plugin instance runs in. */
const sessionDirectory = (context) => {
  const directory = context?.location?.directory;
  return typeof directory === 'string' && directory !== '' ? path.resolve(directory) : null;
};

export default {
  id: 'rules.agent-context',
  setup: async (context) => {
    await context.session.hook('context', (event) => {
      try {
        if (!event || !Array.isArray(event.system)) return;
        const payload = readPayload(payloadFile());
        if (!payload) return;
        const text = textFor(payload, event.agent, sessionDirectory(context));
        if (text === '') return;
        event.system.push({ type: 'text', text });
      } catch {
        // A broken payload must leave the model request untouched.
      }
    });
  },
};
