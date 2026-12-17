// Provider keys (src/providers/keys.js), sign-in per catalog id, the `models` command, baseUrl, the CLI and the doctor
// for the providers of the Pilot agent loop. Every server here is a local fake; no paid API is called.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CATALOG, isCompat } from '../src/providers/catalog.js';
import { getKey, setKey, removeKey, hasKeys, useCipher, useFile, keysFile, listModels } from '../src/providers/keys.js';
import { login, loginStatus, logout, claudeKey } from '../src/providers/auth.js';
import * as settings from '../src/settings.js';
import { createDaemon } from '../src/main.js';
import { validate } from '../src/ipc.js';
import { doctor } from '../src/doctor.js';
import { redact } from '../src/redact.js';

const CLI = new URL('../bin/pilot', import.meta.url).pathname;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-keys-')); dirs.push(d); return d; };
after(() => { useFile(null); useCipher(null); dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
// Test keys are built from pieces, so no file holds a real-looking key.
const KEY = 'test-' + 'k3y'.repeat(6) + '-local';
const out = { signedIn: false, method: null, account: null };
const keyStatus = { signedIn: true, method: 'apiKey', account: null };

// A real cipher in the shape of Electron safeStorage: AES-256-GCM, Buffer out and in.
function aesCipher(secret = crypto.randomBytes(32)) {
  return {
    encrypt(text) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', secret, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decrypt(buf) {
      const d = crypto.createDecipheriv('aes-256-gcm', secret, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

let dir;
beforeEach(() => {
  dir = path.join(tmp(), 'conf');
  useFile(path.join(dir, 'keys.json'));
  useCipher(null);
});

test('keys: file 0600 in a 0700 folder; set, get, remove and hasKeys per id; bad input is refused', () => {
  assert.equal(getKey('gemini'), null);
  setKey('gemini', KEY);
  assert.equal(getKey('gemini'), KEY);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(keysFile()).mode & 0o777, 0o600);
  assert.deepEqual(hasKeys(), Object.fromEntries(CATALOG.map((p) => [p.id, p.id === 'gemini'])));
  setKey('groq', KEY + 'b');
  removeKey('gemini');
  assert.equal(getKey('gemini'), null);
  assert.equal(getKey('groq'), KEY + 'b');
  removeKey('gemini');
  for (const id of ['other', '', null, 5, '__proto__', 'toString']) {
    assert.throws(() => getKey(id), /Unknown agent provider/);
    assert.throws(() => setKey(id, KEY), /Unknown agent provider/);
  }
  for (const key of [null, 5, '', 'short', 'a b c d e f g h', 'x\ny'.repeat(4), 'x'.repeat(401), 'κλειδί-κλειδί']) {
    assert.throws(() => setKey('gemini', key), /valid API key/);
  }
  assert.throws(() => useFile('relative/keys.json'), /absolute/);
  assert.throws(() => useCipher({ encrypt: () => {} }), /encrypt and decrypt/);
  // No temporary file stays behind.
  assert.deepEqual(fs.readdirSync(dir), ['keys.json']);
});

test('keys: a cipher stores the value encrypted; each store reads only its own values; a bad value counts as missing', () => {
  const cipher = aesCipher();
  useCipher(cipher);
  setKey('openrouter', KEY);
  const text = fs.readFileSync(keysFile(), 'utf8');
  assert.ok(!text.includes(KEY), 'the file holds no plain key');
  assert.equal(JSON.parse(text).keys.openrouter.store, 'cipher');
  // A real decode round trip of the stored bytes.
  assert.equal(cipher.decrypt(Buffer.from(JSON.parse(text).keys.openrouter.value, 'base64')), KEY);
  assert.equal(getKey('openrouter'), KEY);
  // The plain store (the daemon without the app) does not read the encrypted value, and keeps its own beside it.
  useCipher(null);
  assert.equal(getKey('openrouter'), null);
  setKey('mistral', KEY);
  useCipher(cipher);
  assert.equal(getKey('mistral'), null);
  assert.equal(getKey('openrouter'), KEY);
  // Another OS key (a new login keyring): the value does not decrypt, so the key is missing, not an error.
  useCipher(aesCipher());
  assert.equal(getKey('openrouter'), null);
  assert.equal(hasKeys().openrouter, false);
  // A decrypt that throws, or gives a value that is not a key, also counts as missing.
  useCipher({ encrypt: cipher.encrypt, decrypt: () => { throw new Error('keyring locked'); } });
  assert.equal(getKey('openrouter'), null);
  useCipher({ encrypt: cipher.encrypt, decrypt: () => 'not a key\n' });
  assert.equal(getKey('openrouter'), null);
  useCipher({ encrypt: () => Buffer.alloc(0), decrypt: cipher.decrypt });
  assert.throws(() => setKey('xai', KEY), /could not be encrypted/);
  // A damaged file holds no key; the next setKey writes a good one.
  useCipher(null);
  fs.writeFileSync(keysFile(), '{not json');
  assert.equal(getKey('mistral'), null);
  setKey('mistral', KEY);
  assert.equal(getKey('mistral'), KEY);
});

test('sign-in per catalog id: key stored, status, logout; key "none" refuses a key; only claude and codex take a subscription', async () => {
  for (const p of CATALOG.filter((x) => isCompat(x.id))) {
    await assert.rejects(login(p.id, { method: 'subscription' }), /API key only/, p.id);
    if (p.key === 'none') {
      assert.deepEqual(await loginStatus(p.id), { signedIn: true, method: null, account: null }, p.id);
      await assert.rejects(login(p.id, { method: 'apiKey', apiKey: KEY }), /needs no API key/, p.id);
      continue;
    }
    assert.deepEqual(await loginStatus(p.id), p.key === 'required' ? out : { signedIn: true, method: null, account: null }, p.id);
    for (const apiKey of [null, 'short', 'x y z w v u', 'x'.repeat(401)]) {
      await assert.rejects(login(p.id, { method: 'apiKey', apiKey }), /valid API key/, p.id);
    }
    assert.deepEqual(await login(p.id, { method: 'apiKey', apiKey: KEY }), keyStatus, p.id);
    assert.deepEqual(await loginStatus(p.id), keyStatus, p.id);
    assert.equal(getKey(p.id), KEY);
    await logout(p.id);
    assert.equal(getKey(p.id), null);
  }
});

test('the Claude API key survives a restart: a second process reads it from the keys file', async () => {
  const conf = path.join(tmp(), 'config.json'), home = tmp();
  const run = (code) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', code], {
      env: { PATH: process.env.PATH, HOME: home, PILOT_CONFIG: conf, CLAUDE_CONFIG_DIR: path.join(home, 'claude') }, timeout: 20000,
    }, (e, stdout) => (e ? reject(e) : resolve(stdout.trim())));
  });
  const auth = JSON.stringify(new URL('../src/providers/auth.js', import.meta.url).href);
  // The key comes on stdin-free argv of a test child only; it is a test value.
  await run(`const a = await import(${auth}); await a.login('claude', { method: 'apiKey', apiKey: ${JSON.stringify(KEY)} });`);
  const keysPath = path.join(path.dirname(conf), 'keys.json');
  assert.equal(fs.statSync(keysPath).mode & 0o777, 0o600);
  const status = await run(`const a = await import(${auth}); console.log(JSON.stringify([await a.loginStatus('claude'), a.claudeKey() === ${JSON.stringify(KEY)}]));`);
  assert.deepEqual(JSON.parse(status), [keyStatus, true]);
  // In this process too, through the same file.
  useFile(keysPath);
  assert.equal(claudeKey(), KEY);
});

test('baseUrl: https anywhere, http only to loopback and the private LAN, no login, query or fragment', () => {
  const good = [['', ''], ['https://api.example.com/v1/', 'https://api.example.com/v1'], ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1'],
    ['http://localhost:1234/v1', 'http://localhost:1234/v1'], ['http://10.0.0.5:8000/v1', 'http://10.0.0.5:8000/v1'],
    ['http://172.16.1.2/v1', 'http://172.16.1.2/v1'], ['http://172.31.255.1/v1', 'http://172.31.255.1/v1'],
    ['http://192.168.1.20:11434/v1', 'http://192.168.1.20:11434/v1'], ['http://[::1]:8000/v1', 'http://[::1]:8000/v1'],
    ['http://[fd12:3456::1]:8000', 'http://[fd12:3456::1]:8000'], ['http://gpu-box.local:11434/v1', 'http://gpu-box.local:11434/v1']];
  for (const [v, want] of good) assert.deepEqual(settings.check('baseUrl', v), { value: want }, v);
  const bad = ['http://api.example.com/v1', 'http://8.8.8.8/v1', 'http://172.32.0.1/v1', 'http://192.169.1.1/v1', 'http://169.254.169.254/latest',
    'http://11.0.0.1', 'http://localhost.evil.com/v1', 'ftp://127.0.0.1', 'file:///etc/passwd', 'javascript:alert(1)',
    'https://user:pass@api.example.com/v1', 'https://api.example.com/v1?key=abc', 'https://api.example.com/v1#x', 'not a url',
    'https://' + 'x'.repeat(300) + '.com', 5, null, true];
  for (const v of bad) assert.ok(settings.check('baseUrl', v).error, JSON.stringify(v));
  // The error never repeats the value (a pasted URL can hold a key).
  assert.ok(!settings.check('baseUrl', 'https://u:sekrit@x.com').error.includes('sekrit'));
});

test('settings: every catalog id is a provider; compat model is free text; a provider change clears baseUrl and the model', () => {
  assert.deepEqual(settings.PROVIDERS, CATALOG.map((p) => p.id));
  let v = settings.update(settings.defaults(), 'provider', 'ollama').values;
  assert.deepEqual([v.provider, v.model, v.baseUrl], ['ollama', '', '']);
  for (const m of ['llama3.2', 'qwen2.5-coder:7b', 'google/gemini-2.5-flash', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'a@b+c']) {
    assert.deepEqual(settings.check('model', m, v), { value: m }, m);
  }
  for (const m of ['a b', 'x'.repeat(201), '../x;rm', 'naïve', 5, null]) assert.ok(settings.check('model', m, v).error, String(m));
  v = settings.update(v, 'baseUrl', 'http://192.168.1.20:11434/v1').values;
  v = settings.update(v, 'model', 'llama3.2').values;
  // Same provider: nothing else changes. Another provider: its address and model start empty, so its key never goes to
  // the old address.
  assert.equal(settings.update(v, 'provider', 'ollama').values.baseUrl, 'http://192.168.1.20:11434/v1');
  const g = settings.update(v, 'provider', 'gemini').values;
  assert.deepEqual([g.model, g.baseUrl], ['', '']);
  const c = settings.update(v, 'provider', 'claude').values;
  assert.deepEqual([c.model, c.baseUrl], ['claude-opus-5-5', '']);
  // Import: provider first, then its address and model.
  const r = settings.imported(settings.defaults(), JSON.stringify({ model: 'llama3.2', baseUrl: 'http://127.0.0.1:11434/v1', provider: 'ollama' }));
  assert.deepEqual([r.values.provider, r.values.model, r.values.baseUrl], ['ollama', 'llama3.2', 'http://127.0.0.1:11434/v1']);
  // load: a compat provider with no model loads with "" and no warning.
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ provider: 'groq', model: '', baseUrl: 'http://8.8.8.8/v1' }));
  const loaded = settings.load(file);
  assert.deepEqual([loaded.values.provider, loaded.values.model, loaded.values.baseUrl], ['groq', '', '']);
  assert.equal(loaded.warnings.length, 1);
});

// ---- A local fake server of the OpenAI-compatible /models ----
async function fakeServer(handler) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization ?? null }); handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}
const json = (body, status = 200) => (req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

test('listModels: ok with the Bearer key, 401, bad JSON, a redirect, a timeout, 10,000 models capped at 500', async (t) => {
  setKey('custom', KEY);
  const ok = await fakeServer(json({ object: 'list', data: [{ id: 'llama3.2', name: 'Llama 3.2' }, { id: 'bad id' }, { id: 'llama3.2' },
    { id: 'qwen:7b', name: 'x\u0007y' }, { id: 5 }, null] }));
  t.after(ok.close);
  const values = { provider: 'custom', baseUrl: ok.url };
  assert.deepEqual(await listModels('custom', { values }), [{ id: 'llama3.2', label: 'Llama 3.2' }, { id: 'qwen:7b', label: 'qwen:7b' }]);
  assert.deepEqual(ok.seen.at(-1), { url: '/v1/models', auth: `Bearer ${KEY}` });
  // No baseUrl for Custom, or the address of another provider: no request.
  await assert.rejects(listModels('custom', { values: { provider: 'gemini', baseUrl: ok.url } }), /server address/);
  await assert.rejects(listModels('claude'), /fixed list/);
  // A required key that is missing: no request at all.
  await assert.rejects(listModels('groq', { values: { provider: 'groq', baseUrl: ok.url } }), /Enter the API key of Groq first/);
  assert.equal(ok.seen.length, 1);

  const cases = [
    [json({ error: { message: `bad key ${KEY}` } }, 401), /refused the API key/],
    [json({ error: 'busy' }, 503), /status 503/],
    [(req, res) => { res.writeHead(200); res.end('{"data": [nope'); }, /cannot read/],
    [json({ data: 'x' }), /cannot read/],
    [(req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/steal' }); res.end(); }, /did not answer/],
  ];
  for (const [handler, want] of cases) {
    const s = await fakeServer(handler);
    try {
      const e = await listModels('custom', { values: { provider: 'custom', baseUrl: s.url } }).then(() => null, (x) => x);
      assert.match(e?.message ?? '', want);
      assert.ok(!e.message.includes(KEY), 'no key in the error');
    } finally { s.close(); }
  }
  const slow = await fakeServer(() => { /* never answers */ });
  try {
    const at = Date.now();
    await assert.rejects(listModels('custom', { values: { provider: 'custom', baseUrl: slow.url }, timeoutMs: 300 }), /did not answer in 0.3 seconds/);
    assert.ok(Date.now() - at < 2000);
  } finally { slow.close(); }
  const many = await fakeServer(json({ data: Array.from({ length: 10000 }, (_, i) => ({ id: `model-${i}` })) }));
  try {
    const list = await listModels('custom', { values: { provider: 'custom', baseUrl: many.url } });
    assert.equal(list.length, 500);
    assert.equal(list[499].id, 'model-499');
  } finally { many.close(); }
  // A local server that is off: the error says how to start it.
  const port = await freePort();
  await assert.rejects(listModels('ollama', { values: { provider: 'ollama', baseUrl: `http://127.0.0.1:${port}/v1` } }), /ollama serve/);
});

function freePort() {
  return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}

// ---- The daemon: the real auth functions, fake agent and desk ----
class FakeAgent extends EventEmitter {
  constructor({ config }) { super(); this.config = config; }
  warm() {} send() {} replace() {} interrupt() {} reset() {} configure() {} close() {}
  get state() { return { agent: 'idle', session: null, model: this.config.model }; }
}
class FakeDesk extends EventEmitter { start() { return Promise.resolve(); } close() {} get ownUp() { return true; } setPeek() {} }
class FakeVoice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'off'; }
  start() {} retag() {} setLang() {} feed() {} stop() {}
}
function client(file) {
  const sock = net.connect(file), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 12000) => {
    for (const end = Date.now() + ms; Date.now() < end; await tick(10)) { const e = events.find(pred); if (e) return e; }
    throw new Error('no matching event; got ' + JSON.stringify(events));
  };
  return { sock, events, until, send: (o) => sock.write(JSON.stringify(o) + '\n'), ready: new Promise((r) => sock.on('connect', r)) };
}
async function daemon(values) {
  const runtime = path.join(tmp(), 'run'), home = tmp();
  const provider = { createAgent: (o) => new FakeAgent(o), login, loginStatus, logout, loginMethods: () => ['subscription', 'apiKey'] };
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: null,
    settings: { ...settings.defaults(), ...values }, provider, speech: null, platform: null, Desk: FakeDesk, Voice: FakeVoice });
  const c = client(path.join(runtime, 'ctl.sock'));
  await c.ready;
  c.send({ cmd: 'subscribe' });
  await c.until((e) => e.ev === 'settings');
  return { d, c, runtime, home, end: async () => { c.sock.destroy(); await d.close(); } };
}
const cli = (runtime, args, input) => new Promise((resolve) => {
  const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, PILOT_RUNTIME: runtime }, timeout: 20000 },
    (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
  child.stdin.end(input ?? '');
});

test('socket: models (fixed list, server list, 401, cap), login and status per id; the key is in no event, log or file but keys.json', async (t) => {
  const server = await fakeServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) return json({ error: 'no' }, 401)(req, res);
    json({ data: Array.from({ length: 10000 }, (_, i) => ({ id: `m-${i}` })) })(req, res);
  });
  t.after(server.close);
  const { d, c, runtime, home, end } = await daemon({ provider: 'custom', baseUrl: server.url, model: 'm-1' });
  try {
    const ev = c.events.find((e) => e.ev === 'settings');
    assert.deepEqual(ev.providers, CATALOG);
    assert.deepEqual(ev.keys, Object.fromEntries(CATALOG.map((p) => [p.id, false])));
    c.send({ cmd: 'models', provider: 'claude' });
    assert.deepEqual((await c.until((e) => e.ev === 'models' && e.provider === 'claude')).models.map((m) => m.id),
      ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
    // No key yet: the server refuses.
    c.send({ cmd: 'models', provider: 'custom' });
    const refused = await c.until((e) => e.ev === 'models' && e.provider === 'custom');
    assert.deepEqual([refused.models, /refused the API key/.test(refused.error)], [[], true]);
    c.events.length = 0;
    // A key through the CLI on stdin; the settings event then says only that it is set.
    const r = await cli(runtime, ['login', 'custom', '--api-key'], KEY + '\n');
    assert.deepEqual([r.code, r.stdout.trim()], [0, 'Signed in to custom with apiKey.']);
    assert.equal((await c.until((e) => e.ev === 'settings' && e.keys?.custom)).keys.custom, true);
    const st = await cli(runtime, ['login-status', 'custom']);
    assert.deepEqual(JSON.parse(st.stdout), { provider: 'custom', ...keyStatus });
    c.send({ cmd: 'models', provider: 'custom' });
    const got = await c.until((e) => e.ev === 'models' && e.provider === 'custom');
    assert.deepEqual([got.models.length, got.models[0], got.error], [500, { id: 'm-0', label: 'm-0' }, undefined]);
    const listed = await cli(runtime, ['models', 'custom']);
    assert.deepEqual([listed.code, listed.stdout.split('\n').length - 1], [0, 500]);
    // Bad input at the socket and the CLI.
    for (const bad of [{ cmd: 'models' }, { cmd: 'models', provider: 'openai' }, { cmd: 'models', provider: 'custom', baseUrl: 'http://x' },
      { cmd: 'login', provider: 'gemini', method: 'subscription' }]) assert.ok(validate(bad).error, JSON.stringify(bad));
    assert.equal((await cli(runtime, ['models', 'nope'])).code, 2);
    assert.equal((await cli(runtime, ['login', 'gemini'])).code, 2);
    assert.equal((await cli(runtime, ['login', 'gemini', '--api-key'], '')).code, 2);
    // Export and the settings file hold no key; only keys.json does.
    c.send({ cmd: 'settings' });
    await c.until((e) => e.ev === 'settings' && e.keys?.custom === true);
    assert.ok(!JSON.stringify(settings.exported(d.settings)).includes(KEY));
    await cli(runtime, ['set', 'lineHeight', '1.8']);
    assert.ok(!fs.readFileSync(path.join(home, 'config.json'), 'utf8').includes(KEY));
    assert.ok(!JSON.stringify(c.events).includes(KEY), 'no event carries the key');
    assert.ok(!JSON.stringify(d.log).includes(KEY), 'no feed item carries the key');
  } finally { await end(); }
  assert.equal(getKey('custom'), KEY);
});

test('doctor: a compat provider lists its models in 5 s; no key warns; a local server that is off gets the way to start it', async (t) => {
  const s = await fakeServer(json({ data: [{ id: 'a' }, { id: 'b' }] }));
  t.after(s.close);
  const providers = { loginStatus };
  const pick = async (values) => (await doctor({ values: { ...settings.defaults(), ...values }, providers, stateDir: tmp(), os: 'linux',
    which: async () => true, mics: async () => [{ id: 'm' }] })).filter((x) => ['login', 'network'].includes(x.id));
  let [sign, net1] = await pick({ provider: 'groq', baseUrl: s.url });
  assert.deepEqual([sign.status, net1.status], ['fail', 'warn']);
  assert.match(sign.fix, /pilot login groq --api-key/);
  setKey('groq', KEY);
  [sign, net1] = await pick({ provider: 'groq', baseUrl: s.url });
  assert.deepEqual([sign.status, net1.status, net1.text], ['ok', 'ok', 'Network: Groq answers with 2 models.']);
  const port = await freePort();
  [sign, net1] = await pick({ provider: 'ollama', baseUrl: `http://127.0.0.1:${port}/v1` });
  assert.deepEqual([sign.status, sign.text], ['ok', 'Sign-in: Ollama runs without an API key.']);
  assert.equal(net1.status, 'fail');
  assert.match(net1.fix, /ollama serve/);
  assert.ok(!net1.text.includes('ollama serve'), 'the way to start it is said once');
  assert.ok(!JSON.stringify([sign, net1]).includes(KEY));
});

test('redact: the key shapes of the new providers', () => {
  const r = (n, abc = 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF0') => Array.from({ length: n }, (_, i) => abc[(i * 7 + n) % abc.length]).join('');
  const cases = [
    ['gemini AIza' + r(35), 'AIza' + r(35)],
    ['groq gsk_' + r(52), r(52)],
    ['grok xai-' + r(80), r(80)],
    ['openrouter sk-or-v1-' + r(64, '0123456789abcdef'), r(64, '0123456789abcdef')],
    ['deepseek sk-' + r(32, '0123456789abcdef'), r(32, '0123456789abcdef')],
    ['together tgp_v1_' + r(43, 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF0_-'), r(43, 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF0_-')],
    // Its segments look like words to the random-token check; only the tgp_v1_ shape catches it.
    ['together tgp_v1_' + 'ab_cd-ef'.repeat(5), 'ab_cd-ef'],
    ['mistral key ' + r(32), r(32)],
  ];
  for (const [text, secret] of cases) {
    const got = redact(text);
    assert.ok(!got.includes(secret), `${text} -> ${got}`);
    assert.ok(got.includes('[redacted]'), got);
  }
  // Model ids and words stay.
  for (const text of ['model llama3.2 and qwen2.5-coder:7b', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'gemini-2.5-flash is fast']) {
    assert.equal(redact(text), text);
  }
});

test('socket and CLI: logout removes a compat key; claude and codex are refused; a new baseUrl makes a new agent with it', async () => {
  const made = [];
  const runtime = path.join(tmp(), 'run'), home = tmp();
  const provider = { createAgent: (o) => { const a = new FakeAgent(o); made.push(a); return a; }, login, loginStatus, logout,
    loginMethods: () => ['subscription', 'apiKey'] };
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: null,
    settings: { ...settings.defaults(), provider: 'groq', model: 'm-1' }, provider, speech: null, platform: null, Desk: FakeDesk,
    Voice: FakeVoice });
  const c = client(path.join(runtime, 'ctl.sock'));
  await c.ready;
  c.send({ cmd: 'subscribe' });
  try {
    await c.until((e) => e.ev === 'settings');
    assert.equal((await cli(runtime, ['login', 'groq', '--api-key'], KEY + '\n')).code, 0);
    assert.equal(getKey('groq'), KEY);
    c.events.length = 0;
    const r = await cli(runtime, ['logout', 'groq']);
    assert.deepEqual([r.code, r.stdout.trim()], [0, 'The key of groq is removed.']);
    assert.equal((await c.until((e) => e.ev === 'settings' && e.keys?.groq === false)).keys.groq, false);
    assert.equal(getKey('groq'), null);
    for (const id of ['claude', 'codex']) {
      assert.ok(validate({ cmd: 'logout', provider: id }).error, id);
      assert.equal((await cli(runtime, ['logout', id])).code, 2, id);
    }
    assert.equal(made.at(-1).config.baseUrl, '');
    assert.equal((await cli(runtime, ['set', 'baseUrl', 'http://127.0.0.1:9/v1'])).code, 0);
    for (let i = 0; i < 500 && made.at(-1).config.baseUrl !== 'http://127.0.0.1:9/v1'; i++) await tick(10);
    assert.equal(made.at(-1).config.baseUrl, 'http://127.0.0.1:9/v1');
  } finally { c.sock.destroy(); await d.close(); }
});
