// The API keys of the providers (SPEC.md "Provider keys"): one file, <config dir>/keys.json, mode 0600 in a 0700 folder.
// The app passes Electron safeStorage (useCipher), so its values are encrypted; the Linux daemon without the app keeps
// plain values in the 0600 file. Each value records its store, and only that store reads it: a value of the other store
// or one that does not decrypt counts as missing, so the user enters the key again. A key never goes to the settings,
// a log, the feed, an error, the env of an agent or a socket reply.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { byId, CATALOG } from './catalog.js';

// A key is one word of printable ASCII (SPEC.md `login`: 8 to 400 characters).
const KEY = /^[!-~]{8,400}$/;
// null: beside the daemon's settings file (PILOT_CONFIG or ~/.config/pilot/config.json), read at each call.
let file = null;
let cipher = null;
// The decoded keys of the file as it was at `stamp` (its inode, size and mtime), for this store.
let cache = null;

const checkId = (id) => { if (typeof id !== 'string' || !byId(id)) throw new Error('Unknown agent provider.'); };
const store = () => (cipher ? 'cipher' : 'plain');

// The keys file of this instance: the app keeps it beside its own settings file. null: the default again.
export function useFile(next) {
  if (next !== null && (typeof next !== 'string' || !path.isAbsolute(next))) throw new Error('The keys file must be an absolute path.');
  file = next;
  cache = null;
}
export const keysFile = () => file
  ?? path.join(path.dirname(process.env.PILOT_CONFIG || path.join(os.homedir(), '.config/pilot/config.json')), 'keys.json');

// { encrypt(text) -> Buffer, decrypt(Buffer) -> text } (Electron safeStorage), or null for plain values.
export function useCipher(next) {
  if (next !== null && (typeof next?.encrypt !== 'function' || typeof next?.decrypt !== 'function')) {
    throw new Error('A cipher needs encrypt and decrypt.');
  }
  cipher = next;
  cache = null;
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function readRaw(file = keysFile()) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('The keys file cannot be read.');
  }
  // A damaged file holds no usable key; the next setKey writes a good one.
  try {
    const raw = JSON.parse(text);
    return isObject(raw) && isObject(raw.keys) ? raw.keys : {};
  } catch { return {}; }
}

function decode(entry) {
  if (!isObject(entry) || entry.store !== store() || typeof entry.value !== 'string') return null;
  if (!cipher) return KEY.test(entry.value) ? entry.value : null;
  try {
    const key = cipher.decrypt(Buffer.from(entry.value, 'base64'));
    return typeof key === 'string' && KEY.test(key) ? key : null;
  } catch { return null; }
}

function stampOf(file) {
  try { const s = fs.statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return 'none'; }
}

// id -> the key, for the store in use. Read once per change of the file.
function decoded() {
  const file = keysFile(), stamp = stampOf(file);
  if (cache?.stamp === stamp && cache.file === file) return cache.keys;
  const raw = readRaw(file), keys = new Map();
  for (const p of CATALOG) {
    const key = Object.hasOwn(raw, p.id) ? decode(raw[p.id]) : null;
    if (key) keys.set(p.id, key);
  }
  cache = { stamp, file, keys };
  return keys;
}

function write(raw) {
  const file = keysFile(), dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  // Through a temporary file and a rename: a reader never sees half a file, and the file is 0600 from its first byte.
  const tmp = path.join(dir, `.keys.json.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, keys: raw }, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`The key could not be saved (${e.code || 'write failed'}).`);
  }
  cache = null;
}

export function getKey(id) {
  checkId(id);
  return decoded().get(id) ?? null;
}

export function setKey(id, key) {
  checkId(id);
  if (typeof key !== 'string' || !KEY.test(key)) throw new Error('Enter a valid API key.');
  let value;
  if (cipher) {
    const data = cipher.encrypt(key);
    if (!Buffer.isBuffer(data) || !data.length) throw new Error('The key could not be encrypted.');
    value = data.toString('base64');
  } else value = key;
  const raw = readRaw();
  raw[id] = { store: store(), value };
  write(raw);
}

export function removeKey(id) {
  checkId(id);
  const raw = readRaw();
  if (!Object.hasOwn(raw, id)) return;
  delete raw[id];
  write(raw);
}

// { id: true|false } for every provider: whether a usable key is stored. Never the key.
export function hasKeys() {
  const keys = decoded();
  return Object.fromEntries(CATALOG.map((p) => [p.id, keys.has(p.id)]));
}

// ---- The model list of an OpenAI-compatible server (the `models` command and pilot doctor) ----
export const MODEL = /^[A-Za-z0-9._:/@+-]{1,200}$/;
export const MODELS_MAX = 500;
const BODY_MAX = 16 * 1024 * 1024;
const LOCAL_HINT = {
  ollama: 'Start Ollama: open the Ollama app, or run ollama serve.',
  lmstudio: 'Start the LM Studio server: in LM Studio open Developer and start the server, or run lms server start.',
  vllm: 'Start vLLM: run vllm serve with your model.',
};
export const startHint = (id) => LOCAL_HINT[id] ?? null;

// The address of a provider: the set baseUrl when it is for this provider, else the catalog address.
export const baseUrlOf = (id, values = {}) => (values.provider === id && values.baseUrl) || byId(id)?.baseUrl || '';

async function readCapped(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > BODY_MAX) throw Object.assign(new Error('too big'), { code: 'BIG' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// GET <base>/models with the stored key -> [{ id, label }] (at most 500, ids of MODEL), or throws a plain sentence that
// names neither the key nor the answer body.
export async function listModels(id, { values = {}, timeoutMs = 8000, fetch = globalThis.fetch } = {}) {
  checkId(id);
  const p = byId(id), base = baseUrlOf(id, values);
  if (p.kind !== 'compat') throw new Error(`${p.name} has a fixed list of models.`);
  if (!base) throw new Error(`Enter the server address of ${p.name} in Settings first.`);
  const key = getKey(id);
  if (!key && p.key === 'required') throw new Error(`Enter the API key of ${p.name} first.`);
  const url = base.replace(/\/+$/, '') + '/models';
  const host = new URL(url).host;
  let res;
  try {
    // A redirect could carry the key to another host: not followed.
    res = await fetch(url, { headers: { accept: 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const late = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const hint = startHint(id);
    throw new Error(`${p.name} (${host}) did not answer${late ? ` in ${timeoutMs / 1000} seconds` : ''}.${hint ? ' ' + hint : ''}`);
  }
  if (res.status === 401 || res.status === 403) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`${p.name} refused the API key. Enter the key again.`);
  }
  if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`${p.name} answered with status ${res.status}.`);
  }
  let body;
  try { body = JSON.parse(await readCapped(res)); } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Error(`${p.name} (${host}) did not answer in ${timeoutMs / 1000} seconds.`);
    throw new Error(`${p.name} sent a model list that Pilot cannot read.`);
  }
  // OpenAI shape { data: [...] }; some servers send the bare array.
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : null;
  if (!list) throw new Error(`${p.name} sent a model list that Pilot cannot read.`);
  const out = [], seen = new Set();
  for (const m of list) {
    if (out.length >= MODELS_MAX) break;
    const mid = m?.id;
    if (typeof mid !== 'string' || !MODEL.test(mid) || seen.has(mid)) continue;
    seen.add(mid);
    const name = m.display_name ?? m.name;
    out.push({ id: mid, label: typeof name === 'string' && /^[^\p{C}]{1,100}$/u.test(name.trim()) ? name.trim() : mid });
  }
  return out;
}
