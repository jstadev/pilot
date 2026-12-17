// Control socket: JSON lines both ways at $PILOT_RUNTIME/ctl.sock, or on Windows the named pipe \\.\pipe\pilot-<user>.
// Every command is checked here; the daemon (main.js) only sees valid ones. A bad line gets an error event on its own
// connection.
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { TYPES, PROVIDERS } from './settings.js';
import { isCompat } from './providers/catalog.js';
import { HISTORY_MAX, QUERY_MAX, APP_MAX, NOTE_MAX, NOTE_LINES, DAY_ID, TURN_ID, MEMORY_ID, appName, noteText } from './memory.js';

// The folder for the socket and the peek frames. Windows has no XDG runtime dir and no uid: the local app data folder.
export function runtimeDir({ env = process.env, platform = process.platform } = {}) {
  if (env.PILOT_RUNTIME) return env.PILOT_RUNTIME;
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local'), 'Pilot');
  return path.join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'pilot');
}
// The control socket. Windows has no Unix socket files with a mode, so a named pipe per user takes its place.
export const ctlPath = (runtime, { platform = process.platform, user = os.userInfo().username } = {}) =>
  platform === 'win32' ? `\\\\.\\pipe\\pilot-${user}` : path.join(runtime, 'ctl.sock');

const LINE_MAX = 64 * 1024;
const TEXT_MAX = 8000;
const IMPORT_MAX = 64 * 1024;
const MODES = ['agent', 'dictate'];
const SWITCH = (v) => v === true || v === false || v === 'toggle';
const PROVIDER = (v) => PROVIDERS.includes(v);
const METHODS = ['subscription', 'apiKey'];
const MODEL_ID = (v) => typeof v === 'string' && /^[\w.:+-]{1,80}$/.test(v);

// ---- History, memory and app notes (src/memory.js): the commands and their sentences for a bad field ----
const optional = (ok) => (v, msg) => v === undefined || ok(v, msg);
const MEMORY_COMMANDS = {
  history: {
    query: optional((v) => typeof v === 'string' && v.length <= QUERY_MAX),
    limit: optional((v) => Number.isInteger(v) && v >= 1 && v <= HISTORY_MAX),
    before: optional((v) => Number.isInteger(v) && v > 0 && v <= 8.64e15),
  },
  history_clear: {
    scope: (v) => ['all', 'day', 'turn'].includes(v),
    id: (v, msg) => msg.scope === 'all' ? v === undefined : typeof v === 'string' && (msg.scope === 'day' ? DAY_ID : TURN_ID).test(v),
  },
  memory_list: {},
  memory_forget: { id: (v) => typeof v === 'string' && MEMORY_ID.test(v) },
  memory_clear: {},
  notes_list: {},
  notes_set: { app: appName, text: noteText },
  notes_delete: { app: appName },
};
const MEMORY_HINT = {
  query: `query must be text of at most ${QUERY_MAX} characters.`,
  limit: `limit must be a whole number from 1 to ${HISTORY_MAX}.`,
  before: 'before must be a time in ms (the at of the last item).',
  scope: 'scope must be "all", "day" or "turn".',
  id: (msg) => msg.cmd === 'memory_forget' ? 'id must be the id of a route or a lesson from memory_list.'
    : msg.scope === 'all' ? 'scope "all" takes no id.' : msg.scope === 'day' ? 'id must be a day like 2026-12-16.' : 'id must be the id of a turn from history.',
  app: `app must be one line of 1 to ${APP_MAX} characters.`,
  text: `text must be 1 to ${NOTE_MAX} characters in at most ${NOTE_LINES} lines.`,
};

// The fields each command takes, and their check.
const COMMANDS = {
  subscribe: {},
  status: {},
  warm: {},
  listen: { on: SWITCH, mode: (v) => v === undefined || MODES.includes(v) },
  mode: { mode: (v) => MODES.includes(v) },
  send: { text: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= TEXT_MAX },
  stop: {},
  new: {},
  peek: { on: SWITCH },
  settings: {},
  // The type here; the allowed values in settings.check (an error with source "settings").
  set: { key: (v) => typeof v === 'string' && Object.hasOwn(TYPES, v), value: (v, msg) => typeof v === TYPES[msg.key] },
  // A settings file (an export of `pilot settings` or the app); settings.imported checks each key in it.
  import: { text: (v) => typeof v === 'string' && v.length > 0 && v.length <= IMPORT_MAX },
  reset: {},
  loginStatus: { provider: PROVIDER },
  // An API key comes only with method "apiKey": one word of 8 to 400 characters. Only claude and codex have a
  // subscription sign-in.
  login: { provider: PROVIDER, method: (v, msg) => METHODS.includes(v) && (v === 'apiKey' || !isCompat(msg.provider)),
    apiKey: (v, msg) => msg.method === 'apiKey' ? typeof v === 'string' && /^\S{8,400}$/.test(v) : v === undefined },
  // Removes the stored key of a provider of the Pilot loop (not claude or codex: their CLI owns that sign-in).
  logout: { provider: (v) => PROVIDER(v) && isCompat(v) },
  // The model list of a provider: the fixed list of claude and codex, else GET <server>/models (src/providers/keys.js).
  models: { provider: PROVIDER },
  // The user's answer to a `confirm` event: its id (32 hex characters) and true or false.
  confirm: { id: (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v), allow: (v) => typeof v === 'boolean' },
  // A UI proves itself with the key of this run (ui.key in the runtime folder, 64 hex characters) before it may confirm.
  ui: { key: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) },
  // Speech models and voices: the id of a catalog model or a Pilot Cloud voice (main.js checks that it exists).
  ensureModel: { id: MODEL_ID },
  removeModel: { id: MODEL_ID },
  sampleVoice: { id: MODEL_ID },
  ...MEMORY_COMMANDS,
  // Read-only checks of the parts Pilot needs (src/doctor.js); the reply is one `doctor` event.
  doctor: {},
};

const HINT = {
  on: 'on must be true, false or "toggle".',
  mode: 'mode must be "agent" or "dictate".',
  text: (msg) => msg.cmd === 'import' ? 'text must be the settings file, at most 64 KB.' : `text must be 1 to ${TEXT_MAX} characters.`,
  value: (msg) => `The value of ${msg.key} must be a ${TYPES[msg.key]}.`,
  provider: `provider must be one of: ${PROVIDERS.join(', ')}.`,
  method: `method must be one of: ${METHODS.join(', ')}. Only claude and codex take "subscription".`,
  apiKey: 'apiKey must be one word of 8 to 400 characters, and only with method "apiKey".',
  id: (msg) => msg.cmd === 'confirm' ? 'id must be the id of a confirm event.' : 'id must be the id of a speech model or a voice, at most 80 characters.',
  allow: 'allow must be true or false.',
  key: (msg) => msg.cmd === 'ui' ? 'key must be the 64 hex characters of ui.key.' : `key must be one of: ${Object.keys(TYPES).join(', ')}.`,
};

// A parsed line -> { cmd } or { error }.
export function validate(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { error: 'Send one JSON object per line.' };
  // Only text: Object.hasOwn would turn ["status"] into "status".
  if (typeof msg.cmd !== 'string') return { error: 'The cmd field is missing.' };
  const fields = Object.hasOwn(COMMANDS, msg.cmd) ? COMMANDS[msg.cmd] : null;
  if (!fields) return { error: `Unknown command "${msg.cmd.slice(0, 40)}".` };
  for (const key of Object.keys(msg)) {
    if (key !== 'cmd' && !Object.hasOwn(fields, key)) return { error: `The ${msg.cmd} command takes no field "${key.slice(0, 40)}".` };
  }
  for (const [key, ok] of Object.entries(fields)) {
    const hint = (Object.hasOwn(MEMORY_COMMANDS, msg.cmd) ? MEMORY_HINT : HINT)[key];
    if (!ok(msg[key], msg)) return { error: typeof hint === 'function' ? hint(msg) : hint };
  }
  return { cmd: msg };
}

// A client that stops reading is dropped once 1 MB waits for it; it can connect again.
const QUEUE_MAX = 1024 * 1024;
const write = (sock, ev) => {
  if (sock.destroyed || !sock.writable) return;
  sock.write(JSON.stringify(ev) + '\n');
  if (sock.writableLength > QUEUE_MAX) sock.destroy();
};

// Emits 'command'(cmd, client). broadcast() reaches subscribed clients, reply() one client.
export class Ipc extends EventEmitter {
  // `path`: the socket or pipe; tests give their own pipe name, as one Windows user has one pipe per name.
  constructor({ runtime, path: file = ctlPath(runtime) }) {
    super();
    this.dir = runtime;
    this.path = file;
    this.pipe = file.startsWith('\\\\');
    this.clients = new Set();
    this.subscribed = new Set();
    this.server = null;
    this.keyFile = path.join(runtime, 'ui.key');
    this.#key = null;
  }

  #key;
  #trusted = new WeakSet();
  // A trusted UI may answer a confirm: an in-process client (the Electron bridge, not a socket) or a socket client that
  // sent the key of this run. The agent's shell cannot read the key: safety.js and its sandbox deny the runtime folder.
  trusted(client) { return !(client instanceof net.Socket) || this.#trusted.has(client); }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    // The key file is written only once no other daemon owns the socket: a refused second start keeps its key valid.
    const writeKey = () => {
      this.#key = crypto.randomBytes(32);
      fs.rmSync(this.keyFile, { force: true });
      fs.writeFileSync(this.keyFile, this.#key.toString('hex'), { mode: 0o600, flag: 'wx' });
    };
    // A pipe ends with its server, so a second daemon on it fails to listen.
    if (this.pipe) {
      this.server = net.createServer((sock) => this.#client(sock));
      await new Promise((resolve, reject) => {
        this.server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error('Another Pilot daemon runs on ' + this.path) : e));
        this.server.listen(this.path, resolve);
      });
      writeKey();
      return;
    }
    // A socket left by a crash: remove it only when nothing answers on it.
    if (fs.existsSync(this.path)) {
      if (await answers(this.path)) throw new Error('Another Pilot daemon runs on ' + this.path);
      fs.unlinkSync(this.path);
    }
    // Before the socket listens: a UI that connects reads the key of this run.
    writeKey();
    this.server = net.createServer((sock) => this.#client(sock));
    const old = process.umask(0o177);
    try {
      await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.path, resolve); });
    } finally { process.umask(old); }
    fs.chmodSync(this.path, 0o600);
  }

  #client(sock) {
    this.clients.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        if (line.trim()) this.#line(sock, line);
      }
      if (buf.length > LINE_MAX) { buf = ''; this.#tooLong(sock); }
    });
    const gone = () => { this.clients.delete(sock); this.subscribed.delete(sock); };
    sock.on('close', gone);
    sock.on('error', gone);
  }

  // The connection closes once the error is out: the rest of that line is not read.
  #tooLong(sock) {
    this.reply(sock, { ev: 'error', source: 'ipc', message: 'The line is longer than 64 KB.' });
    sock.destroySoon();
  }

  #line(sock, line) {
    if (sock.destroyed || !sock.writable) return;
    if (Buffer.byteLength(line) > LINE_MAX) return this.#tooLong(sock);
    let msg;
    try { msg = JSON.parse(line); } catch { return this.reply(sock, { ev: 'error', source: 'ipc', message: 'The line is not valid JSON.' }); }
    const { cmd, error } = validate(msg);
    if (error) return this.reply(sock, { ev: 'error', source: 'ipc', message: error });
    if (cmd.cmd === 'ui') {
      const ok = this.#key && crypto.timingSafeEqual(Buffer.from(cmd.key, 'hex'), this.#key);
      if (ok) this.#trusted.add(sock);
      else this.reply(sock, { ev: 'error', source: 'ipc', message: 'The UI key is wrong. Read it again from ui.key.' });
      return;
    }
    this.emit('command', cmd, sock);
  }

  subscribe(sock) { this.subscribed.add(sock); }
  reply(sock, ev) { write(sock, ev); }
  broadcast(ev) { for (const sock of this.subscribed) write(sock, ev); }

  close() {
    for (const sock of this.clients) sock.destroy();
    this.server?.close();
    if (this.#key) try { fs.unlinkSync(this.keyFile); } catch { /* gone */ }
    if (!this.pipe) try { fs.unlinkSync(this.path); } catch { /* gone */ }
  }
}

function answers(file) {
  return new Promise((resolve) => {
    const sock = net.connect(file);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
}
