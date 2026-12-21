import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validate, Ipc, runtimeDir, ctlPath } from '../src/ipc.js';
import { createDaemon, isStop } from '../src/main.js';
import { startFakeCloud } from './fixtures/fake-cloud.mjs';

const CLI = new URL('../bin/pilot', import.meta.url).pathname;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-ipc-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Stand-ins for the agent and desk lanes, with the interfaces of SPEC.md.
class FakeAgent extends EventEmitter {
  constructor({ config }) { super(); this.calls = []; this.warms = 0; this.config = config; }
  warm() { this.warms++; }
  send(text) { this.calls.push(['send', text]); }
  interrupt() { this.calls.push(['interrupt']); }
  reset() { this.calls.push(['reset']); }
  close() { this.calls.push(['close']); }
  get state() { return { agent: 'idle', session: null, model: 'opus' }; }
}
class FakeDesk extends EventEmitter {
  constructor() { super(); this.peek = []; this.hyprCalls = []; }
  hypr(...args) { this.hyprCalls.push(args); return Promise.resolve(''); }
  start() { return Promise.resolve(); }
  close() {}
  get ownUp() { return true; }
  setPeek(on) { this.peek.push(on); }
}
// A voice stand-in: tests drive its events by hand.
class FakeVoice extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.listening = false; this.state = 'off'; }
  start(tag) { this.starts = (this.starts || 0) + 1; this.tag = tag; this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  retag(tag) { if (this.listening) this.tag = tag; }
  setLang(lang) { this.opts.lang = lang; }
  stop() { if (!this.listening) return; this.listening = false; this.state = 'off'; this.emit('state', 'off'); }
}

// A client on the control socket that collects every event.
function client(file) {
  const sock = net.connect(file), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) { const e = events.find(pred); if (e) return e; }
    throw new Error('no matching event; got ' + JSON.stringify(events));
  };
  return { sock, events, until, send: (o) => sock.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n'), ready: new Promise((r) => sock.on('connect', r)), closed: new Promise((r) => sock.on('close', r)) };
}

const cli = (runtime, ...args) => new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { env: { ...process.env, PILOT_RUNTIME: runtime } },
  (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

async function daemon(extra = {}) {
  const runtime = path.join(tmp(), 'run'), stateDir = tmp(), typed = [], home = tmp();
  const settingsFile = path.join(home, 'pilot', 'config.json'), bindsFile = path.join(home, 'bindings.lua');
  fs.writeFileSync(bindsFile, '-- the user\'s own line\n');
  // Dictation types through the desk (the platform part).
  class TypingDesk extends FakeDesk { async typeText(text) { typed.push(text); } }
  const d = await createDaemon({ runtime, stateDir, settingsFile, bindsFile, config: { model: 'opus' }, provider: { createAgent: (o) => new FakeAgent(o) },
    speech: null, platform: null, Desk: TypingDesk, Voice: FakeVoice, ...extra });
  return { d, runtime, stateDir, typed, settingsFile, bindsFile, sock: path.join(runtime, 'ctl.sock') };
}

test('validate accepts the SPEC commands and refuses bad fields', () => {
  for (const ok of [{ cmd: 'subscribe' }, { cmd: 'status' }, { cmd: 'listen', on: true }, { cmd: 'listen', on: 'toggle', mode: 'dictate' },
    { cmd: 'mode', mode: 'agent' }, { cmd: 'send', text: 'hi' }, { cmd: 'stop' }, { cmd: 'new' }, { cmd: 'peek', on: false },
    { cmd: 'settings' }, { cmd: 'set', key: 'lang', value: 'fr' }, { cmd: 'set', key: 'keys.talk', value: 'x' },
    { cmd: 'set', key: 'popups', value: false }, { cmd: 'set', key: 'popupSeconds', value: 99 }, { cmd: 'import', text: '{}' }, { cmd: 'reset' }]) {
    assert.deepEqual(validate(ok), { cmd: ok });
  }
  const bad = [null, [], 'x', {}, { cmd: 'rm' }, { cmd: 'listen' }, { cmd: 'listen', on: 'yes' }, { cmd: 'listen', on: true, mode: 'x' },
    { cmd: 'mode' }, { cmd: 'send', text: '' }, { cmd: 'send', text: '   ' }, { cmd: 'send', text: 'x'.repeat(8001) }, { cmd: 'send', text: 5 },
    { cmd: 'stop', extra: 1 }, { cmd: 'peek', on: 1 }, { cmd: '__proto__' }, { cmd: 'toString' }, { cmd: 'settings', key: 'lang' },
    { cmd: 'set' }, { cmd: 'set', key: 'lang' }, { cmd: 'set', key: 'keys', value: {} }, { cmd: 'set', key: 'audioCmd', value: 'x' },
    { cmd: 'set', key: 'toString', value: 'x' }, { cmd: 'set', key: 'popups', value: 'false' }, { cmd: 'set', key: 'popupSeconds', value: '8' },
    { cmd: 'set', key: 'lang', value: null }, { cmd: 'set', key: 'keys.talk', value: ['SUPER', 'T'] }, { cmd: 'set', key: 'pill', value: 'always', x: 1 },
    { cmd: 'import' }, { cmd: 'import', text: '' }, { cmd: 'import', text: {} }, { cmd: 'import', text: 'x'.repeat(65537) }, { cmd: 'reset', all: true }];
  for (const b of bad) assert.ok(validate(b).error, JSON.stringify(b));
  assert.deepEqual(validate({ cmd: 'send', text: 'x'.repeat(8000) }).error, undefined);
  assert.equal(validate({ cmd: 'import', text: 5 }).error, 'text must be the settings file, at most 64 KB.');
});

test('the socket is 0600 in a 0700 dir, a stale socket goes, a live one stays', async () => {
  const runtime = path.join(tmp(), 'run');
  fs.mkdirSync(runtime);
  // A stale socket file from a crash.
  const stale = net.createServer().listen(path.join(runtime, 'ctl.sock'));
  await new Promise((r) => stale.on('listening', r));
  stale.close(); stale.unref();
  const leftover = path.join(runtime, 'ctl.sock');
  if (!fs.existsSync(leftover)) fs.writeFileSync(leftover, '');
  const ipc = new Ipc({ runtime });
  await ipc.start();
  try {
    assert.equal(fs.statSync(runtime).mode & 0o777, 0o700);
    assert.equal(fs.statSync(ipc.path).mode & 0o777, 0o600);
    await assert.rejects(new Ipc({ runtime }).start(), /Another Pilot daemon/);
  } finally { ipc.close(); }
  assert.equal(fs.existsSync(ipc.path), false);
});

test('runtimeDir and ctlPath: XDG runtime dir and ctl.sock on Linux, app data folder and a named pipe on Windows', () => {
  assert.equal(runtimeDir({ env: { PILOT_RUNTIME: '/tmp/x' }, platform: 'win32' }), '/tmp/x');
  assert.equal(runtimeDir({ env: { XDG_RUNTIME_DIR: '/run/user/7' }, platform: 'linux' }), '/run/user/7/pilot');
  assert.equal(runtimeDir({ env: {}, platform: 'linux' }), `/run/user/${process.getuid()}/pilot`);
  assert.equal(runtimeDir({ env: { LOCALAPPDATA: 'C:\\Users\\petro\\AppData\\Local' }, platform: 'win32' }), 'C:\\Users\\petro\\AppData\\Local\\Pilot');
  assert.match(runtimeDir({ env: {}, platform: 'win32' }), /AppData\\Local\\Pilot$/);
  assert.equal(ctlPath('/run/user/7/pilot', { platform: 'linux' }), '/run/user/7/pilot/ctl.sock');
  assert.equal(ctlPath('C:\\x\\Pilot', { platform: 'win32', user: 'petro' }), '\\\\.\\pipe\\pilot-petro');
});

// The pipe branch on Linux: Node makes a socket file with the pipe name in the working dir, so the test runs in a temp dir.
test('a pipe path: JSON lines round trip, a second daemon on the pipe fails, close leaves no unlink to do', async (t) => {
  const cwd = process.cwd(), dir = tmp(), runtime = path.join(dir, 'run');
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const file = ctlPath(runtime, { platform: 'win32', user: 'test' });
  const ipc = new Ipc({ runtime, path: file });
  assert.equal(ipc.pipe, true);
  await ipc.start();
  try {
    ipc.on('command', (cmd, sock) => ipc.reply(sock, { ev: 'state', got: cmd.cmd }));
    await assert.rejects(new Ipc({ runtime, path: file }).start(), /Another Pilot daemon runs on \\\\\.\\pipe\\pilot-test/);
    const sock = net.connect(file);
    sock.setEncoding('utf8');
    sock.write('{"cmd":"status"}\n{"cmd":"nope"}\n');
    let buf = '';
    for await (const chunk of sock) { buf += chunk; if (buf.split('\n').length > 2) break; }
    sock.destroy();
    assert.deepEqual(buf.trim().split('\n').map((l) => JSON.parse(l)),
      [{ ev: 'state', got: 'status' }, { ev: 'error', source: 'ipc', message: 'Unknown command "nope".' }]);
  } finally { ipc.close(); }
});

test('bad lines get an error on their own connection only', async () => {
  const { d, sock } = await daemon();
  const a = client(sock), b = client(sock);
  try {
    await a.ready; await b.ready;
    b.send({ cmd: 'subscribe' });
    await b.until((e) => e.ev === 'state');
    a.send('not json');
    a.send({ cmd: 'listen', on: 'maybe' });
    a.send({ cmd: 'fly' });
    await a.until((e) => e.message === 'Unknown command "fly".');
    assert.deepEqual(a.events.map((e) => [e.ev, e.source]), [['error', 'ipc'], ['error', 'ipc'], ['error', 'ipc']]);
    assert.equal(b.events.filter((e) => e.ev === 'error').length, 0);
    // A line over 64 KB closes that connection.
    a.send('x'.repeat(70 * 1024));
    await a.until((e) => /64 KB/.test(e.message));
    await a.closed;
  } finally { a.sock.destroy(); b.sock.destroy(); await d.close(); }
});

test('subscribe sends state and the last 30 log items, then every event', async () => {
  const { d, sock, stateDir } = await daemon();
  for (let i = 0; i < 35; i++) d.agent.emit('text', 'reply ' + i);
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    await c.until((e) => e.text === 'reply 34');
    assert.equal(c.events[0].ev, 'state');
    assert.equal(c.events[1].ev, 'settings');
    assert.equal(c.events[1].values.keys.talk, 'SUPER + ALT + SPACE');
    assert.equal(c.events[2].ev, 'log');
    assert.deepEqual(Object.keys(c.events[0]).sort(), ['agent', 'ev', 'listening', 'mode', 'model', 'own', 'peek', 'session', 'stt', 'voice']);
    const logs = c.events.filter((e) => e.ev === 'log');
    assert.equal(logs.length, 30);
    assert.equal(logs[0].text, 'reply 5');
    d.agent.emit('action', { tool: 'click', desktop: 'own', label: 'Click Save at 812,440', x: 812, y: 440 });
    await c.until((e) => e.ev === 'action' && e.x === 812);
    await c.until((e) => e.ev === 'log' && e.kind === 'action');
    await d.close();
    const file = path.join(stateDir, 'log', new Date().toLocaleDateString('sv') + '.jsonl');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(stateDir, 'log')).mode & 0o777, 0o700);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 36);
    assert.deepEqual(lines.at(-1).kind, 'action');
  } finally { c.sock.destroy(); await d.close(); }
});

test('finals go to the agent, stop words interrupt, dictate mode types', async () => {
  const { d, sock, typed } = await daemon();
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'listen', on: true });
    await c.until((e) => e.ev === 'state' && e.listening && e.voice === 'ready');
    d.voice.emit('final', { text: 'Open the browser', engine: 'cloud', tag: d.voice.tag });
    d.voice.emit('final', { text: 'Σταμάτα.', engine: 'cloud', tag: d.voice.tag });
    await c.until((e) => e.ev === 'final' && e.text === 'Σταμάτα.' && e.mode === 'agent');
    assert.deepEqual(d.agent.calls.filter((x) => x[0] !== 'close'), [['send', 'Open the browser'], ['interrupt']]);
    c.send({ cmd: 'mode', mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.mode === 'dictate');
    d.voice.emit('final', { text: 'Γεια σου', engine: 'cloud', tag: d.voice.tag });
    d.voice.emit('final', { text: 'κόσμε.', engine: 'cloud', tag: d.voice.tag });
    await c.until((e) => e.ev === 'typed' && e.text === ' κόσμε.');
    assert.deepEqual(typed, ['Γεια σου', ' κόσμε.']);
    c.send({ cmd: 'peek', on: 'toggle' });
    await c.until((e) => e.ev === 'state' && e.peek === true);
    assert.deepEqual(d.desk.peek, [true]);
    const seen = c.events.length;
    c.send({ cmd: 'stop' });
    await c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'state' && !e.listening && e.voice === 'off');
    assert.equal(d.agent.calls.filter((x) => x[0] === 'interrupt').length, 2);
  } finally { c.sock.destroy(); await d.close(); }
});

test('isStop knows the stop words and nothing longer', () => {
  for (const w of ['stop', 'Stop.', 'cancel!', 'σταμάτα', 'Στοπ']) assert.ok(isStop(w), w);
  for (const w of ['stop the music', 'σταματάω', '']) assert.ok(!isStop(w), w);
});

test('CLI talks to a real daemon', async () => {
  const { d, runtime } = await daemon();
  try {
    const status = await cli(runtime, 'status');
    assert.equal(status.code, 0);
    const state = JSON.parse(status.stdout);
    assert.equal(state.ev, 'state');
    assert.equal(state.model, 'opus');
    assert.equal(state.own, 'up');
    assert.equal((await cli(runtime, 'send', 'open', 'the', 'files')).code, 0);
    assert.deepEqual(d.agent.calls[0], ['send', 'open the files']);
    assert.equal((await cli(runtime, 'listen', 'on', '--mode', 'dictate')).code, 0);
    assert.equal(d.voice.listening, true);
    assert.equal(JSON.parse((await cli(runtime, 'status')).stdout).mode, 'dictate');
    assert.equal((await cli(runtime, 'listen')).code, 0);
    assert.equal(d.voice.listening, false);
    assert.equal((await cli(runtime, 'new')).code, 0);
    assert.ok(d.agent.calls.some((x) => x[0] === 'reset'));
    const bad = await cli(runtime, 'mode', 'loud');
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Usage/);
  } finally { await d.close(); }
  const down = await cli(runtime, 'status');
  assert.equal(down.code, 1);
  assert.equal(down.stderr.trim(), 'Pilot is not running. Start it: systemctl --user start pilot');
});

// The real Voice with a capture command that talks without end and a Pilot Cloud stand-in that answers each part after
// 100 ms (speechEngine "cloud").
const talking = [process.execPath, '-e', 'const b = Buffer.alloc(3200); for (let i = 0; i < 1600; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 3)), i * 2); setInterval(() => process.stdout.write(b), 100)'];
const CLOUD_TOKEN = 'pc_' + 'A1b2C3d4E5'.repeat(4) + 'xyz';
const realVoice = async () => {
  const cloud = await startFakeCloud({ token: CLOUD_TOKEN, stt: { text: 'Dear Anna', lang: 'en' }, delayMs: 100 });
  after(() => cloud.close());
  return daemon({ Voice: undefined, config: { model: 'opus', audioCmd: talking },
    settings: { ...(await import('../src/settings.js')).defaults(), speechEngine: 'cloud', cloudUrl: cloud.url, cloudToken: CLOUD_TOKEN } });
};

test('a dictated part still in transcription is typed after a switch to agent mode, never sent to the agent; the mic stays on', async () => {
  const { d, sock, typed } = await realVoice();
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening && e.mode === 'dictate');
    await new Promise((r) => setTimeout(r, 800));
    // Super+Alt+Space: listen toggle --mode agent, in the middle of a dictated sentence.
    c.send({ cmd: 'listen', on: 'toggle', mode: 'agent' });
    const fin = await c.until((e) => e.ev === 'final');
    assert.equal(fin.mode, 'dictate');
    await c.until((e) => e.ev === 'typed' && e.text === 'Dear Anna');
    assert.deepEqual(typed, ['Dear Anna']);
    assert.deepEqual(d.agent.calls.filter((x) => x[0] === 'send'), []);
    assert.equal(d.state().mode, 'agent');
    // The talk key switched the mode and the mic listens again, now in agent mode.
    await c.until((e) => e.ev === 'state' && e.listening && e.mode === 'agent' && e.voice !== 'off');
    assert.equal(d.voice.listening, true);
    assert.deepEqual(d.voice.s.tag, { mode: 'agent' });
  } finally { c.sock.destroy(); await d.close(); }
});

// the key of a mode starts and stops it; the key of the other mode switches and keeps listening.
test('toggle shortcuts: start, stop in the same mode, switch to the other mode without a stop', async () => {
  const { d, sock } = await daemon();
  const c = client(sock);
  const press = async (mode) => {
    const seen = c.events.length;
    c.send({ cmd: 'listen', on: 'toggle', mode });
    c.send({ cmd: 'status' });
    return c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'state');
  };
  try {
    await c.ready;
    // Off, the dictation key: dictation starts.
    assert.deepEqual(await press('dictate').then((s) => [s.listening, s.mode]), [true, 'dictate']);
    const started = d.voice.starts;
    // Dictating, the talk key: agent mode, still listening, the mic restarted once so the open part keeps its mode.
    assert.deepEqual(await press('agent').then((s) => [s.listening, s.mode]), [true, 'agent']);
    assert.deepEqual([d.voice.listening, d.voice.tag, d.voice.starts - started], [true, { mode: 'agent' }, 1]);
    // Talking, the dictation key: dictation, still listening.
    assert.deepEqual(await press('dictate').then((s) => [s.listening, s.mode]), [true, 'dictate']);
    assert.deepEqual(d.voice.tag, { mode: 'dictate' });
    // Dictating, the dictation key: the mic stops, and the mode goes back to "Mode at start" (agent).
    assert.deepEqual(await press('dictate').then((s) => [s.listening, s.mode]), [false, 'agent']);
    // Off, the talk key: agent mode starts; the talk key again stops it.
    assert.deepEqual(await press('agent').then((s) => [s.listening, s.mode]), [true, 'agent']);
    assert.deepEqual(await press('agent').then((s) => [s.listening, s.mode]), [false, 'agent']);
    // A toggle without a mode stays a plain toggle.
    c.send({ cmd: 'listen', on: 'toggle' });
    await c.until((e) => e.ev === 'state' && e.listening && e.mode === 'agent');
  } finally { c.sock.destroy(); await d.close(); }
});

test('stop drops the cut-off part: the agent is interrupted and gets no new message', async () => {
  const { d, sock, typed } = await realVoice();
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'listen', on: true });
    await c.until((e) => e.ev === 'state' && e.listening);
    await new Promise((r) => setTimeout(r, 800));
    c.send({ cmd: 'stop' });
    await c.until((e) => e.ev === 'state' && !e.listening && e.voice === 'off');
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(d.agent.calls.filter((x) => x[0] !== 'close'), [['interrupt']]);
    assert.equal(c.events.filter((e) => e.ev === 'final').length, 0);
    assert.deepEqual(typed, []);
  } finally { c.sock.destroy(); await d.close(); }
});

test('the desk turning peek off by itself sends a state with peek false', async () => {
  const { d, sock } = await daemon();
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'peek', on: true });
    await c.until((e) => e.ev === 'state' && e.peek === true);
    const seen = c.events.length;
    d.desk.emit('peekoff');
    await c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'state' && e.peek === false);
    assert.equal(d.state().peek, false);
  } finally { c.sock.destroy(); await d.close(); }
});

test('a client that stops reading is dropped once 1 MB waits for it', async () => {
  const runtime = path.join(tmp(), 'run');
  const ipc = new Ipc({ runtime });
  ipc.on('command', (cmd, sock) => ipc.subscribe(sock));
  await ipc.start();
  const c = client(ipc.path);
  try {
    await c.ready;
    c.sock.pause();
    c.send({ cmd: 'subscribe' });
    for (const end = Date.now() + 2000; !ipc.subscribed.size && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    assert.equal(ipc.subscribed.size, 1);
    const big = 'x'.repeat(60 * 1024);
    for (let i = 0; i < 40; i++) ipc.broadcast({ ev: 'log', text: big });
    for (const end = Date.now() + 2000; ipc.subscribed.size && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    assert.equal(ipc.subscribed.size, 0);
    assert.equal(ipc.clients.size, 0);
  } finally { c.sock.destroy(); ipc.close(); }
});

test('no warm start at daemon start (idle memory), a warm start at agent listen; done carries firstMs; a spoken part notes live or batch', async () => {
  const { d, sock, stateDir } = await daemon();
  const c = client(sock);
  try {
    await c.ready;
    await new Promise((r) => setImmediate(r));
    assert.equal(d.agent.warms, 0);
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening);
    assert.equal(d.agent.warms, 0, 'dictate mode does not warm the agent');
    c.send({ cmd: 'listen', on: false });
    await c.until((e) => e.ev === 'state' && !e.listening);
    c.send({ cmd: 'listen', on: true, mode: 'agent' });
    await c.until((e) => e.ev === 'state' && e.listening && e.mode === 'agent');
    assert.equal(d.agent.warms, 1);
    d.voice.emit('final', { text: 'Open spitogatos', engine: 'local', tag: d.voice.tag });
    d.voice.emit('final', { text: 'in Athens', engine: 'cloud', tag: d.voice.tag });
    const a = await c.until((e) => e.ev === 'log' && e.text === 'Open spitogatos');
    const b = await c.until((e) => e.ev === 'log' && e.text === 'in Athens');
    assert.equal(a.via, 'batch');
    assert.equal(b.via, 'batch');
    d.agent.emit('done', { ok: true, summary: 'Opened.', ms: 2100, firstMs: 900 });
    d.agent.emit('done', { ok: true, summary: 'Hi.', ms: 300, firstMs: null });
    const one = await c.until((e) => e.ev === 'done' && e.summary === 'Opened.');
    const two = await c.until((e) => e.ev === 'done' && e.summary === 'Hi.');
    assert.equal(one.firstMs, 900);
    assert.equal(two.firstMs, null);
  } finally { c.sock.destroy(); await d.close(); }
  const day = fs.readdirSync(path.join(stateDir, 'log'))[0];
  const lines = fs.readFileSync(path.join(stateDir, 'log', day), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.filter((l) => l.kind === 'you').map((l) => l.via), ['batch', 'batch']);
  assert.deepEqual(lines.filter((l) => l.kind === 'done').map((l) => [l.ms, l.firstMs]), [[2100, 900], [300, null]]);
});

test('set validates, saves, applies and broadcasts; a bad value leaves the file as it was', async () => {
  const { d, sock, settingsFile, bindsFile } = await daemon();
  const a = client(sock), b = client(sock);
  try {
    await a.ready; await b.ready;
    b.send({ cmd: 'subscribe' });
    await b.until((e) => e.ev === 'settings');
    a.send({ cmd: 'set', key: 'lang', value: 'en' });
    await b.until((e) => e.ev === 'settings' && e.values.lang === 'en');
    assert.equal(d.voice.opts.lang, 'en');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).lang, 'en');
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(settingsFile)).mode & 0o777, 0o700);
    // mode applies to the current mode at once.
    a.send({ cmd: 'set', key: 'mode', value: 'dictate' });
    await b.until((e) => e.ev === 'state' && e.mode === 'dictate');
    // model and effort go to agent.configure when the agent has it.
    d.agent.configure = (o) => d.agent.calls.push(['configure', o]);
    a.send({ cmd: 'set', key: 'effort', value: 'high' });
    await b.until((e) => e.ev === 'settings' && e.values.effort === 'high');
    assert.deepEqual(d.agent.calls.at(-1), ['configure', { model: 'claude-opus-5-5', effort: 'high', answerLength: 'short' }]);
    // keys rewrite the bindings block and reload Hyprland.
    a.send({ cmd: 'set', key: 'keys.talk', value: 'super + ctrl + t' });
    await b.until((e) => e.ev === 'settings' && e.values.keys.talk === 'SUPER + CTRL + T');
    const binds = fs.readFileSync(bindsFile, 'utf8');
    assert.ok(binds.startsWith('-- the user\'s own line\n-- pilot:start'));
    assert.match(binds, /o\.bind\("SUPER \+ CTRL \+ T", "Pilot: talk to the agent", ".*\/\.local\/bin\/pilot listen toggle --mode agent"\)/);
    assert.deepEqual(d.desk.hyprCalls, [['reload']]);
    // Bad values: an error to that client only, nothing saved.
    const saved = fs.readFileSync(settingsFile, 'utf8');
    a.send({ cmd: 'set', key: 'lang', value: 'xx' });
    a.send({ cmd: 'set', key: 'keys.dictate', value: 'SUPER + CTRL + T' });
    a.send({ cmd: 'set', key: 'popupSeconds', value: 21 });
    a.send({ cmd: 'set', key: 'popups', value: 'no' });
    await a.until((e) => e.source === 'ipc' && /popups must be a boolean/.test(e.message));
    assert.deepEqual(a.events.filter((e) => e.ev === 'error').map((e) => e.source), ['settings', 'settings', 'settings', 'ipc']);
    assert.match(a.events[1].message, /already the talk key/);
    assert.equal(b.events.filter((e) => e.ev === 'error').length, 0);
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), saved);
    assert.equal(d.settings.lang, 'en');
    // settings replies the whole table with options.
    a.send({ cmd: 'settings' });
    const ev = await a.until((e) => e.ev === 'settings');
    assert.deepEqual(ev.values, { autoUpdate: true, provider: 'claude', baseUrl: '', lang: 'en', mode: 'dictate', model: 'claude-opus-5-5', effort: 'high',
      keys: { talk: 'SUPER + CTRL + T', dictate: 'SUPER + ALT + D', stop: 'SUPER + ALT + X', peek: 'SUPER + ALT + P' },
      popups: true, popupSeconds: 5, popupScale: 1.5, typingEffect: true, pill: 'always', answerLength: 'short', lineHeight: 1.6, voiceReply: true, voice: 'auto',
      voiceEl: 'auto', voiceRate: 1, voiceVolume: 1, speechEngine: 'local', sttModel: 'auto', theme: 'system', cloudUrl: '', cloudToken: false, dictationStyle: 'clean', instantCommands: true, memory: true, historyDays: 30,
      addressCheck: true, micDevice: 'default', uiLanguage: 'auto', shellAccess: true, mainScreen: 'auto' });
    assert.deepEqual(Object.keys(ev.options), ['provider', 'model', 'effort', 'answerLength', 'mode', 'voice', 'voiceEl', 'voiceRate',
      'voiceVolume', 'lang', 'speechEngine', 'sttModel', 'micDevice', 'dictationStyle', 'historyDays', 'theme', 'lineHeight', 'uiLanguage', 'pill', 'popupSeconds', 'popupScale']);
    assert.deepEqual(ev.options.lang.slice(0, 2), [{ value: 'auto', label: 'Automatic' }, { value: 'mix', label: 'Greek and English' }]);
  } finally { a.sock.destroy(); b.sock.destroy(); await d.close(); }
});

test('the daemon starts with the saved settings and notes load warnings in the feed', async () => {
  const { d, sock } = await daemon({ settings: { ...(await import('../src/settings.js')).defaults(), mode: 'dictate', model: 'claude-haiku-5-5' },
    warnings: ['lang must be one of: mix, el, en. Pilot uses "mix".'] });
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    await c.until((e) => e.ev === 'log' && e.kind === 'error' && /lang must be/.test(e.text));
    assert.equal(c.events[0].mode, 'dictate');
    assert.equal(d.agent.config.model, 'claude-haiku-5-5');
    assert.equal(d.agent.config.effort, 'low');
  } finally { c.sock.destroy(); await d.close(); }
});

test('CLI settings and set talk to a real daemon', async () => {
  const { d, runtime, settingsFile } = await daemon();
  try {
    const shown = await cli(runtime, 'settings', '--json');
    assert.equal(shown.code, 0);
    assert.equal(JSON.parse(shown.stdout).keys.peek, 'SUPER + ALT + P');
    assert.equal((await cli(runtime, 'set', 'popups', 'false')).code, 0);
    assert.equal((await cli(runtime, 'set', 'popupSeconds', '8')).code, 0);
    assert.equal((await cli(runtime, 'set', 'keys.talk', 'SUPER', '+', 'ALT', '+', 'T')).code, 0);
    const file = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual([file.popups, file.popupSeconds, file.keys.talk], [false, 8, 'SUPER + ALT + T']);
    const bad = await cli(runtime, 'set', 'popupSeconds', '30');
    assert.equal(bad.code, 1);
    assert.equal(bad.stderr.trim(), 'popupSeconds must be a whole number from 2 to 20.');
    assert.equal((await cli(runtime, 'set', 'lang')).code, 2);
  } finally { await d.close(); }
});

test('import and reset over the socket: many keys at once, applied and broadcast; a bad file changes nothing', async () => {
  const { d, sock, settingsFile } = await daemon();
  const a = client(sock), b = client(sock);
  try {
    await a.ready; await b.ready;
    b.send({ cmd: 'subscribe' });
    await b.until((e) => e.ev === 'settings');
    b.events.length = 0;
    a.send({ cmd: 'import', text: JSON.stringify({ pilotSettings: 1, values: { lang: 'en', mode: 'dictate', voiceVolume: 0.5, keys: { talk: 'SUPER + CTRL + T' } } }) });
    const ev = await b.until((e) => e.ev === 'settings' && e.values.lang === 'en');
    assert.deepEqual([ev.values.mode, ev.values.voiceVolume, ev.values.keys.talk], ['dictate', 0.5, 'SUPER + CTRL + T']);
    // Each changed key applied: the voice language, the mode of now, the Hyprland binds.
    assert.equal(d.voice.opts.lang, 'en');
    await b.until((e) => e.ev === 'state' && e.mode === 'dictate');
    assert.deepEqual(d.desk.hyprCalls, [['reload']]);
    const saved = fs.readFileSync(settingsFile, 'utf8');
    assert.equal(JSON.parse(saved).voiceVolume, 0.5);
    // Bad files: an error to that client only; the file and the values stay.
    for (const text of ['not json', '[1]', '{"lang":"xx"}', '{"nope":1}', '{"pilotSettings":2,"values":{}}', '{"keys":{"talk":"SUPER + ALT + D"}}']) {
      a.events.length = 0;
      a.send({ cmd: 'import', text });
      const err = await a.until((e) => e.ev === 'error');
      assert.equal(err.source, 'settings', text);
    }
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), saved);
    assert.equal(d.settings.lang, 'en');
    assert.equal(b.events.filter((e) => e.ev === 'error').length, 0);
    // Reset: the defaults, saved and applied.
    b.events.length = 0;
    a.send({ cmd: 'reset' });
    await b.until((e) => e.ev === 'settings' && e.values.lang === 'auto' && e.values.keys.talk === 'SUPER + ALT + SPACE');
    assert.equal(d.voice.opts.lang, 'auto');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).voiceVolume, 1);
  } finally { a.sock.destroy(); b.sock.destroy(); await d.close(); }
});

test('CLI settings by group, import and reset talk to a real daemon', async () => {
  const { d, runtime, settingsFile } = await daemon();
  try {
    const shown = await cli(runtime, 'settings');
    assert.equal(shown.code, 0);
    const lines = shown.stdout.split('\n');
    assert.deepEqual(lines.filter((l) => l && !l.startsWith('  ')), ['General', 'Agent', 'Voice', 'Speech', 'Shortcuts', 'Appearance', 'Pilot Cloud']);
    assert.ok(lines.includes('  Voice volume: 1   (voiceVolume)'), shown.stdout);
    assert.ok(lines.includes('  Talk to the agent: "SUPER + ALT + SPACE"   (keys.talk)'), shown.stdout);
    assert.ok(lines.includes('  Device token: not set   (cloudToken)'), shown.stdout);
    const file = path.join(tmp(), 'mine.json');
    fs.writeFileSync(file, JSON.stringify({ popupSeconds: 9, theme: 'dark' }));
    const imp = await cli(runtime, 'import', file);
    assert.equal(imp.code, 0, imp.stderr);
    assert.equal(imp.stdout.trim(), 'The settings file is imported.');
    assert.deepEqual([JSON.parse(fs.readFileSync(settingsFile, 'utf8')).popupSeconds, d.settings.theme], [9, 'dark']);
    // Bad input: a bad value, a missing file, a file over 64 KB, no file.
    fs.writeFileSync(file, JSON.stringify({ popupSeconds: 99 }));
    const bad = await cli(runtime, 'import', file);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /popupSeconds must be a whole number from 2 to 20\. Nothing changed\./);
    // A missing or unreadable file: the plain reason, exit 1, no usage text (live run bug 6).
    const missing = await cli(runtime, 'import', path.join(file, 'missing'));
    assert.deepEqual([missing.code, missing.stderr.trim()], [1, `The file ${path.join(file, 'missing')} does not exist.`]);
    const gone = await cli(runtime, 'import', '/nonexistent-pilot.json');
    assert.deepEqual([gone.code, gone.stderr.trim()], [1, 'The file /nonexistent-pilot.json does not exist.']);
    const folder = await cli(runtime, 'import', tmp());
    assert.equal(folder.code, 1);
    assert.match(folder.stderr, /is a folder, not a file\.\n$/);
    fs.writeFileSync(file, ' '.repeat(65 * 1024));
    const big = await cli(runtime, 'import', file);
    assert.deepEqual([big.code, big.stderr.trim()], [1, 'The settings file must be at most 64 KB.']);
    assert.equal((await cli(runtime, 'import')).code, 2);
    assert.equal(d.settings.popupSeconds, 9);
    const reset = await cli(runtime, 'reset');
    assert.equal(reset.code, 0, reset.stderr);
    assert.equal(reset.stdout.trim(), 'The settings are back to their defaults.');
    assert.deepEqual([d.settings.popupSeconds, d.settings.theme], [5, 'system']);
    assert.equal((await cli(runtime, 'reset', 'now')).code, 2);
  } finally { await d.close(); }
});

test('the feed, popups and errors never show a secret: agent text, done summary, action label and errors are redacted', async () => {
  const { d, sock, stateDir } = await daemon();
  const b = client(sock);
  const key = 'sk-ant-api03-' + 'a1B2c3D4e5F6g7H8i9J0'.repeat(2);
  try {
    await b.ready;
    b.send({ cmd: 'subscribe' });
    await b.until((e) => e.ev === 'state');
    d.agent.emit('text', `Your key is ${key}.`);
    d.agent.emit('action', { tool: 'web_type', desktop: 'user', label: `Type password: hunter2x on example.com` });
    d.agent.emit('done', { ok: false, summary: `Failed with ${key}`, ms: 5 });
    d.agent.emit('error', `Bad token ${key}`);
    await b.until((e) => e.ev === 'error' && e.source === 'agent');
    const all = JSON.stringify(b.events);
    assert.doesNotMatch(all, /a1B2c3D4|hunter2x/);
    assert.equal(b.events.find((e) => e.ev === 'agent_text').text, 'Your key is [redacted].');
    assert.equal(b.events.find((e) => e.ev === 'action').label, 'Type password: [redacted] on example.com');
    assert.equal(b.events.find((e) => e.ev === 'done').summary, 'Failed with [redacted]');
    await d.close();
    // The day log on disk too (a real file).
    const logDir = path.join(stateDir, 'log'), day = fs.readdirSync(logDir)[0];
    const text = fs.readFileSync(path.join(logDir, day), 'utf8');
    assert.match(text, /\[redacted\]/);
    assert.doesNotMatch(text, /a1B2c3D4|hunter2x/);
  } finally { b.sock.destroy(); await d.close(); }
});

test('dictation style polish: the daemon calls providers.complete of the chosen provider and types its answer', async () => {
  const asked = [];
  const complete = async (provider, req) => { asked.push([provider, req.text, typeof req.system, req.signal instanceof AbortSignal]); return 'I have an apple.'; };
  const { d, sock, typed } = await daemon({ provider: { createAgent: (o) => new FakeAgent(o), complete } });
  const c = client(sock);
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    c.send({ cmd: 'set', key: 'dictationStyle', value: 'polish' });
    await c.until((e) => e.ev === 'settings' && e.values.dictationStyle === 'polish');
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening && e.mode === 'dictate');
    d.voice.emit('final', { text: 'i has a apple', engine: 'cloud', tag: d.voice.tag });
    await c.until((e) => e.ev === 'typed');
    assert.deepEqual(asked, [['claude', 'i has a apple', 'string', true]]);
    assert.deepEqual(typed, ['I have an apple.']);
  } finally { c.sock.destroy(); await d.close(); }
});
