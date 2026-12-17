// QA of the Linux daemon and the CLI as a user runs them: a real `node src/main.js` process in its own home, runtime
// dir, state, config and CDP ports, and the real `bin/pilot`. A failing check of a known bug carries { todo: 'bug N' }
// (docs/QA.md).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'Unix socket test' : false;
const dirs = [], procs = [];
// The agent process of a warm provider may still write to its home for a moment after the daemon exits.
after(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 1500));
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function home(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-qa-'));
  dirs.push(dir);
  if (config !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), config, { mode: 0o600 });
  return dir;
}
const envOf = (dir) => ({ ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir, PILOT_RUNTIME: path.join(dir, 'run'), PILOT_STATE: path.join(dir, 'state'),
  PILOT_CONFIG: path.join(dir, 'config.json'), PILOT_CDP_PORTS: '9601,9602', WAYLAND_DISPLAY: '', HYPRLAND_INSTANCE_SIGNATURE: '' });
const sock = (dir) => path.join(dir, 'run', 'ctl.sock');

// Starts the daemon; resolves when it listens, or with its exit when it stops first.
function daemon(dir) {
  const p = spawn(process.execPath, [path.join(ROOT, 'src/main.js')], { env: envOf(dir), stdio: ['ignore', 'ignore', 'pipe'] });
  procs.push(p);
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.ready = new Promise((resolve) => {
    p.stderr.on('data', () => { if (err.includes('pilot: listening on')) resolve('listening'); });
    p.on('exit', (code) => resolve(`exit ${code}`));
  });
  p.err = () => err;
  return p;
}
const stop = (p) => new Promise((r) => { if (p.exitCode !== null) return r(); p.on('exit', r); p.kill('SIGTERM'); });

// Runs bin/pilot; resolves { code, out, err }.
function cli(dir, args, input) {
  return new Promise((resolve) => {
    const c = execFile(process.execPath, [path.join(ROOT, 'bin/pilot'), ...args], { env: envOf(dir), timeout: 15000 },
      (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    c.stdin.end(input ?? '');
  });
}

// A raw socket client that collects events.
function client(dir) {
  const s = net.connect(sock(dir)), events = [];
  let buf = '';
  s.setEncoding('utf8');
  s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  s.events = events;
  s.send = (o) => s.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n');
  return new Promise((r) => s.on('connect', () => r(s)));
}
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('timed out');
}

test('daemon: socket 0600, runtime dir 0700, CLI status, set and settings', { skip, timeout: 60000 }, async () => {
  const dir = home(), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  try {
    assert.equal(fs.statSync(sock(dir)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dir, 'run')).mode & 0o777, 0o700);
    const st = await cli(dir, ['status']);
    assert.equal(st.code, 0, st.err);
    assert.equal(JSON.parse(st.out).ev, 'state');
    const set = await cli(dir, ['set', 'lineHeight', '1.8']);
    assert.equal(set.code, 0, set.err);
    const file = path.join(dir, 'config.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lineHeight, 1.8);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const s = await cli(dir, ['settings', '--json']);
    assert.equal(JSON.parse(s.out).lineHeight, 1.8);
  } finally { await stop(d); }
});

test('CLI: bad arguments exit 2 with the usage, bad values exit 1 and change nothing', { skip, timeout: 60000 }, async () => {
  const dir = home(), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  try {
    for (const args of [['bogus'], ['mode', 'fly'], ['listen', 'maybe'], ['send', '   '], ['set'], ['set', 'lang'],
      ['set', 'cloudToken', 'pc_secret'], ['login', 'gemini'], ['login', 'claude', '--key'], ['login-status'], ['stop', 'now']]) {
      const r = await cli(dir, args);
      assert.equal(r.code, 2, `pilot ${args.join(' ')}: ${r.err}`);
      assert.match(r.err, /Usage:/);
      assert.doesNotMatch(r.err, /pc_secret/);
    }
    for (const [args, msg] of [[['set', 'popupSeconds', '99'], /popupSeconds/], [['set', 'nope', 'x'], /key must be one of/],
      [['set', 'theme', 'neon'], /theme/], [['set', 'lineHeight', '1.85'], /lineHeight/]]) {
      const r = await cli(dir, args);
      assert.equal(r.code, 1, `pilot ${args.join(' ')}`);
      assert.match(r.err, msg);
    }
    assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
    // The token goes on stdin; a bad one is refused without an echo.
    const t = await cli(dir, ['set', 'cloudToken'], 'pc_tooshort');
    assert.equal(t.code, 1);
    assert.doesNotMatch(t.err, /tooshort/);
    // An API key with spaces never reaches the provider.
    const k = await cli(dir, ['login', 'claude', '--api-key'], 'two words');
    assert.equal(k.code, 1);
    assert.doesNotMatch(k.err + k.out, /two words/);
  } finally { await stop(d); }
});

test('socket: two clients both get broadcasts; a bad line errors only to its sender', { skip, timeout: 60000 }, async () => {
  const dir = home(), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  try {
    const a = await client(dir), b = await client(dir);
    a.send({ cmd: 'subscribe' }); b.send({ cmd: 'subscribe' });
    await until(() => a.events.some((e) => e.ev === 'settings') && b.events.some((e) => e.ev === 'settings'));
    const na = a.events.length, nb = b.events.length;
    a.send('{not json');
    a.send({ cmd: 'send', text: 'x'.repeat(8001) });
    await until(() => a.events.slice(na).filter((e) => e.ev === 'error').length === 2);
    a.send({ cmd: 'set', key: 'popupSeconds', value: 7 });
    await until(() => b.events.slice(nb).some((e) => e.ev === 'settings' && e.values.popupSeconds === 7));
    assert.equal(b.events.slice(nb).filter((e) => e.ev === 'error' && e.source === 'ipc').length, 0);
    // A line over the 64 KB limit ends that client only.
    const closed = new Promise((r) => a.on('close', r));
    a.write('x'.repeat(70 * 1024));
    await closed;
    const st = await cli(dir, ['status']);
    assert.equal(st.code, 0, st.err);
    b.destroy();
  } finally { await stop(d); }
});

test('a killed daemon: the CLI says it is not running, and a new daemon takes the stale socket', { skip, timeout: 60000 }, async () => {
  const dir = home(), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  d.kill('SIGKILL');
  await new Promise((r) => d.on('exit', r));
  const r = await cli(dir, ['status']);
  assert.equal(r.code, 1);
  assert.match(r.err, /Pilot is not running/);
  const d2 = daemon(dir);
  try {
    assert.equal(await d2.ready, 'listening', d2.err());
    assert.equal((await cli(dir, ['status'])).code, 0);
  } finally { await stop(d2); }
});

test('a second daemon on the same runtime dir does not take the socket of the first', { skip, timeout: 60000 }, async () => {
  const dir = home(), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  const d2 = daemon(dir);
  try {
    const second = await Promise.race([d2.ready, new Promise((r) => setTimeout(() => r('still running'), 8000))]);
    assert.match(second, /^exit [1-9]/, 'the second daemon started');
    const a = await client(dir);
    a.send({ cmd: 'status' });
    await until(() => a.events.length);
    a.destroy();
  } finally { await stop(d2); await stop(d); }
});

test('a corrupt config file: the daemon starts on defaults, the feed says why, the file stays', { skip, timeout: 60000 }, async () => {
  const dir = home('{"lang": "el",'), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  try {
    const a = await client(dir);
    a.send({ cmd: 'subscribe' });
    await until(() => a.events.some((e) => e.ev === 'log' && /not valid JSON/.test(e.text)));
    assert.equal(a.events.find((e) => e.ev === 'settings').values.lang, 'auto');
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), '{"lang": "el",');
    a.destroy();
  } finally { await stop(d); }
});

test('listen without a microphone program: an audio error, the daemon keeps running', { skip, timeout: 60000 }, async () => {
  const dir = home(JSON.stringify({ audioCmd: ['/nonexistent/pw-record'] })), d = daemon(dir);
  assert.equal(await d.ready, 'listening', d.err());
  try {
    const a = await client(dir);
    a.send({ cmd: 'subscribe' });
    await until(() => a.events.some((e) => e.ev === 'settings'));
    a.send({ cmd: 'listen', on: true });
    const err = await until(() => a.events.find((e) => e.ev === 'error'), 15000);
    assert.match(err.source, /^(audio|speech|stt)$/);
    assert.equal(d.exitCode, null);
    assert.equal((await cli(dir, ['status'])).code, 0);
    a.destroy();
  } finally { await stop(d); }
});
