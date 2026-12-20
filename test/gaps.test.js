// Round 5 gaps: speech for Pilot, the last answer, mic choice, pilot doctor, result limits, password blackout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import jpeg from 'jpeg-js';
import { createDaemon } from '../src/main.js';
import { doctor, explain, format } from '../src/doctor.js';
import { parsePactlJson, parsePactlShort, listMics, remember, micChoices, captureCommand, checkMic } from '../src/audio.js';
import { CAPTURE } from '../src/voice.js';
import { createTools, capText, capRows, LIMITS, blackout, pageSecretBoxes } from '../src/tools.js';
import { Elements } from '../src/elements.js';
import { defaults } from '../src/settings.js';

const CLI = new URL('../bin/pilot', import.meta.url).pathname;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-gaps-'));

class FakeAgent extends EventEmitter {
  constructor() { super(); this.sent = []; }
  send(text) { this.sent.push(text); }
  replace(text) { this.sent.push(text); }
  interrupt() {} reset() {} close() {} warm() {}
  configure() {}
  get state() { return { agent: 'idle', session: null, model: 'opus' }; }
}
class FakeVoice extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.cmd = opts.audioCmd; this.listening = false; this.state = 'off'; this.starts = 0; }
  start() { this.starts++; this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  retag() {} setLang() {}
  stop() { if (!this.listening) return; this.listening = false; this.state = 'off'; this.emit('state', 'off'); }
}

function client(file) {
  const sock = net.connect(file), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) { const e = events.find(pred); if (e) return e; }
    throw new Error('no matching event; got ' + JSON.stringify(events));
  };
  return { sock, events, until, send: (o) => sock.write(JSON.stringify(o) + '\n'), ready: new Promise((r) => sock.on('connect', r)) };
}

async function daemon(settings = {}, extra = {}) {
  const runtime = path.join(tmp(), 'run'), stateDir = tmp(), typed = [], agents = [];
  class Desk extends EventEmitter {
    get ownUp() { return false; } start() {} close() {} setPeek() {} hypr() { return Promise.resolve(''); }
    async typeText(text) { typed.push(text); }
  }
  const d = await createDaemon({ runtime, stateDir, settingsFile: path.join(stateDir, 'config.json'), bindsFile: null,
    settings: { ...defaults(), ...settings }, provider: { createAgent: () => { const a = new FakeAgent(); agents.push(a); return a; },
      loginStatus: async () => ({ signedIn: true, method: 'subscription', account: null }) },
    speech: null, platform: null, Desk, Voice: FakeVoice, ...extra });
  const c = client(path.join(runtime, 'ctl.sock'));
  await c.ready;
  c.send({ cmd: 'subscribe' });
  await c.until((e) => e.ev === 'settings');
  return { d, c, typed, agents, runtime, end: async () => { c.sock.destroy(); await d.close(); } };
}

// ---- 1. Speech for Pilot ----
test('agent mode: chatter stays out with a feed note, a request goes to the agent, addressCheck off sends all', async () => {
  const { d, c, agents, end } = await daemon();
  try {
    d.voice.emit('final', { text: 'Hi mom, talk to you later!', engine: 'batch', tag: { mode: 'agent' } });
    await c.until((e) => e.ev === 'log' && e.text === 'Not for Pilot: Hi mom, talk to you later!');
    d.voice.emit('final', { text: 'Ο Γιώργος είπε ότι θα αργήσει', engine: 'batch', tag: { mode: 'agent' } });
    await c.until((e) => e.ev === 'log' && /^Not for Pilot: Ο Γιώργος/.test(e.text));
    // An early part that is chatter does not start a turn either.
    d.voice.emit('early', { text: 'He said he would be late again.', tag: { mode: 'agent' } });
    d.voice.emit('final', { text: 'Open Gmail.', engine: 'live', tag: { mode: 'agent' } });
    await c.until((e) => e.ev === 'log' && e.kind === 'you' && e.text === 'Open Gmail.');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(agents[0].sent, ['Open Gmail.']);
    c.send({ cmd: 'set', key: 'addressCheck', value: false });
    await c.until((e) => e.ev === 'settings' && e.values.addressCheck === false);
    d.voice.emit('final', { text: 'Hi mom', engine: 'batch', tag: { mode: 'agent' } });
    await c.until((e) => e.ev === 'log' && e.kind === 'you' && e.text === 'Hi mom');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(agents[0].sent, ['Open Gmail.', 'Hi mom']);
    // Bad value: refused, nothing changes.
    c.send({ cmd: 'set', key: 'addressCheck', value: 'yes' });
    await c.until((e) => e.ev === 'error' && /addressCheck must be a boolean/.test(e.message));
    // Typed messages are never checked: the user meant them.
    c.send({ cmd: 'set', key: 'addressCheck', value: true });
    await c.until((e) => e.ev === 'settings' && e.values.addressCheck === true);
    c.send({ cmd: 'send', text: 'Hi mom' });
    await c.until((e) => e.ev === 'log' && e.kind === 'you' && e.text === 'Hi mom' && e !== c.events.find((x) => x.kind === 'you' && x.text === 'Hi mom'));
  } finally { await end(); }
});

// ---- 6. Insert the last answer ----
test('"insert that" types the last agent answer in dictate and agent mode; no answer yet names the cause', async () => {
  const { d, c, typed, agents, end } = await daemon({ mode: 'dictate' });
  try {
    d.voice.emit('final', { text: 'Insert that.', engine: 'batch', tag: { mode: 'dictate' } });
    await c.until((e) => e.ev === 'error' && e.source === 'desk' && /no answer to type yet/.test(e.message));
    agents[0].emit('text', 'Working on it.');
    agents[0].emit('text', 'The flight leaves at 9:40 from Athens.');
    agents[0].emit('done', { ok: true, summary: 'The flight leaves at 9:40', ms: 900, firstMs: 100 });
    d.voice.emit('final', { text: 'Type the answer', engine: 'batch', tag: { mode: 'dictate' } });
    await c.until((e) => e.ev === 'typed' && e.text === 'The flight leaves at 9:40 from Athens.');
    d.voice.emit('final', { text: 'Γράψε την απάντηση.', engine: 'live', tag: { mode: 'agent' } });
    await c.until(() => typed.length === 2);
    assert.deepEqual(typed, ['The flight leaves at 9:40 from Athens.', 'The flight leaves at 9:40 from Athens.']);
    assert.deepEqual(agents[0].sent, []);
    // A failed turn keeps the earlier answer.
    agents[0].emit('text', 'Partial text');
    agents[0].emit('done', { ok: false, summary: 'failed', ms: 1, firstMs: null });
    d.voice.emit('final', { text: 'insert that', engine: 'batch', tag: { mode: 'dictate' } });
    await c.until(() => typed.length === 3);
    assert.equal(typed[2], 'The flight leaves at 9:40 from Athens.');
  } finally { await end(); }
});

// ---- 2. Doctor ----
const linuxCtx = ({ values, ...over } = {}) => ({
  os: 'linux', values: { ...defaults(), ...values }, stateDir: os.tmpdir(),
  speech: { models: { list: () => [{ id: 'small', kind: 'stt', installed: true }, { id: 'vad', kind: 'vad', installed: true }] } },
  providers: { loginStatus: async () => ({ signedIn: true, method: 'subscription', account: null }) },
  fetch: async () => ({ ok: true, status: 200 }), statfs: async () => ({ bavail: 50 * 2 ** 20, bsize: 4096 }),
  which: async () => true, mics: async () => [{ id: 'alsa_input.usb', label: 'USB mic' }], ...over,
});

test('doctor: every check passes on a ready Linux computer, one line each', async () => {
  const checks = await doctor(linuxCtx());
  assert.deepEqual(checks.map((c) => c.id), ['mic', 'models', 'typing', 'login', 'network', 'cloud', 'disk']);
  assert.ok(checks.every((c) => c.status === 'ok'), JSON.stringify(checks));
  assert.equal(format(checks).split('\n').length, 7);
});

test('doctor: each failure names the cause and the fix; a hanging or throwing check fails alone', async () => {
  const checks = await doctor(linuxCtx({
    values: { micDevice: 'alsa_input.gone', speechEngine: 'cloud', cloudUrl: 'https://cloud.example.com', cloudToken: 'pc_' + 'a'.repeat(43) },
    providers: { loginStatus: async () => ({ signedIn: false, method: null, account: null }) },
    fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); },
    statfs: async () => ({ bavail: 10, bsize: 4096 }), which: async () => false,
    speech: { models: { list: () => { throw new Error('boom'); } } },
  }));
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.mic.status, 'fail');
  assert.match(by.mic.fix, /System default/);
  assert.equal(by.models.status, 'ok'); // cloud speech needs no models
  assert.match(by.typing.fix, /wtype/);
  assert.match(by.login.fix, /pilot login claude/);
  assert.match(by.network.text, /api\.anthropic\.com\) does not answer/);
  assert.match(by.cloud.text, /does not answer/);
  assert.equal(by.disk.status, 'fail');
  for (const c of checks) assert.ok(!JSON.stringify(c).includes('a'.repeat(43)), 'no token in the output');
  const hung = await doctor(linuxCtx({ providers: { loginStatus: () => new Promise(() => {}) }, mics: async () => { throw new Error('x'); } }));
  assert.equal(hung.find((c) => c.id === 'login').status, 'fail');
  assert.match(hung.find((c) => c.id === 'login').text, /no answer in time/);
  assert.equal(hung.find((c) => c.id === 'mic').status, 'fail');
});

test('doctor on Windows and macOS reads the platform permissions (injected platform)', async () => {
  const perms = (granted) => async () => [
    { id: 'accessibility', name: 'Accessibility', granted, url: 'x-apple.systempreferences:a' },
    { id: 'microphone', name: 'Microphone', granted, url: 'x-apple.systempreferences:m' }];
  const mac = await doctor(linuxCtx({ os: 'darwin', desk: { permissions: perms(false) } }));
  assert.equal(mac.find((c) => c.id === 'mic').status, 'fail');
  assert.match(mac.find((c) => c.id === 'typing').text, /Accessibility is off/);
  // Each permission that is off goes with its id (the app's Fix), and the fix is words, not a settings URL.
  assert.deepEqual(mac.find((c) => c.id === 'mic').perms, ['microphone']);
  assert.deepEqual(mac.find((c) => c.id === 'typing').perms, ['accessibility']);
  assert.equal(mac.find((c) => c.id === 'typing').fix, 'Push Fix, then turn on Pilot in System Settings, Privacy & Security, Accessibility.');
  assert.ok(mac.every((c) => !/x-apple/.test(c.fix ?? '')));
  // Screen Recording works only after macOS reopens Pilot; the fix says so.
  const screen = await doctor(linuxCtx({ os: 'darwin', desk: { permissions: async () => [{ id: 'screen', name: 'Screen Recording', granted: false, url: 'x' }] } }));
  assert.match(screen.find((c) => c.id === 'typing').fix, /Screen Recording\. macOS then reopens Pilot\.$/);
  // Not asked yet: a warning, since macOS asks on first use.
  const ask = await doctor(linuxCtx({ os: 'darwin', desk: { permissions: async () => [{ id: 'microphone', name: 'Microphone', granted: false, state: 'ask', url: 'x' }] } }));
  assert.equal(ask.find((c) => c.id === 'mic').status, 'warn');
  assert.deepEqual(ask.find((c) => c.id === 'mic').perms, ['microphone']);
  const win = await doctor(linuxCtx({ os: 'win32', desk: { permissions: perms(true) } }));
  assert.ok(['mic', 'typing'].every((id) => win.find((c) => c.id === id).status === 'ok'));
  const none = await doctor(linuxCtx({ os: 'win32', desk: null, speech: null, providers: null }));
  assert.equal(none.find((c) => c.id === 'models').status, 'fail');
  assert.equal(none.find((c) => c.id === 'login').status, 'fail');
});

test('explain: an agent error names the cause and the next step', () => {
  assert.match(explain('Claude AI usage limit reached|1734000000'), /usage limit.*API key/);
  assert.match(explain('429 Too Many Requests'), /too many requests/);
  assert.match(explain('Error: 401 {"type":"authentication_error"}'), /not signed in.*pilot login/);
  assert.match(explain('API Error: 529 overloaded_error'), /busy/);
  assert.match(explain('fetch failed: getaddrinfo ENOTFOUND api.anthropic.com'), /cannot reach.*pilot doctor/);
  assert.equal(explain('The tool failed'), 'The tool failed. Run pilot doctor to find the cause.');
  for (const v of [undefined, null, '', 42]) assert.equal(typeof explain(v), 'string');
});

test('doctor over the control socket and pilot doctor (real socket, real CLI); bad fields refused', async () => {
  const { c, runtime, end } = await daemon();
  try {
    c.send({ cmd: 'doctor', fix: true });
    await c.until((e) => e.ev === 'error' && e.source === 'ipc' && /takes no field "fix"/.test(e.message));
    c.send({ cmd: 'doctor' });
    const ev = await c.until((e) => e.ev === 'doctor', 20000);
    assert.deepEqual(ev.checks.map((x) => x.id), ['mic', 'models', 'typing', 'login', 'network', 'cloud', 'disk']);
    assert.equal(ev.checks.find((x) => x.id === 'login').status, 'ok');
    assert.equal(ev.checks.find((x) => x.id === 'models').status, 'fail'); // no speech part in this daemon
    const out = await new Promise((resolve) => execFile(process.execPath, [CLI, 'doctor'], { env: { ...process.env, PILOT_RUNTIME: runtime }, timeout: 30000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
    assert.equal(out.code, 1);
    assert.match(out.stdout, /^fail  Speech models: the speech part did not load\. Fix: /m);
    assert.match(out.stdout, /Sign-in: signed in to Claude/);
    assert.equal(out.stdout.trim().split('\n').length, 7);
  } finally { await end(); }
});

// ---- 5. Mic choice ----
test('mic list: pactl JSON and short output, monitors left out, bad entries dropped', async () => {
  const json = JSON.stringify([
    { name: 'alsa_output.pci.analog-stereo.monitor', description: 'Monitor of Speakers', monitor_of_sink: 'alsa_output.pci.analog-stereo' },
    { name: 'alsa_input.usb-Blue_Yeti-00.analog-stereo', description: 'Yeti Stereo Microphone\u0007', monitor_of_sink: null },
    { name: '-evil', description: 'x' }, { name: 'a b', description: 'x' }, null, 5]);
  assert.deepEqual(parsePactlJson(json), [{ id: 'alsa_input.usb-Blue_Yeti-00.analog-stereo', label: 'Yeti Stereo Microphone' }]);
  assert.deepEqual(parsePactlJson('not json'), []);
  assert.deepEqual(parsePactlJson('{}'), []);
  assert.deepEqual(parsePactlShort('47\talsa_output.x.monitor\tPipeWire\n48\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\n'),
    [{ id: 'alsa_input.pci-0000_00_1f.3.analog-stereo', label: 'alsa_input.pci-0000_00_1f.3.analog-stereo' }]);
  const calls = [];
  const list = await listMics({ os: 'linux', exec: async (cmd, args) => { calls.push([cmd, ...args]); if (args[0] === '--format=json') throw new Error('old pactl'); return '1\tmic.one\tPipeWire\n'; } });
  assert.deepEqual(list, [{ id: 'mic.one', label: 'mic.one' }]);
  assert.deepEqual(calls, [['pactl', '--format=json', 'list', 'sources'], ['pactl', 'list', 'short', 'sources']]);
  assert.equal(await listMics({ os: 'linux', exec: async () => { throw new Error('no pactl'); } }), null);
  // Windows and macOS: the app's list.
  assert.deepEqual(remember([{ id: 'a'.repeat(64), label: 'Realtek Mic' }, { id: '', label: 'x' }, 'bad', { id: '-x' }]), [{ id: 'a'.repeat(64), label: 'Realtek Mic' }]);
  assert.deepEqual(await listMics({ os: 'win32' }), [{ id: 'a'.repeat(64), label: 'Realtek Mic' }]);
  assert.deepEqual(micChoices('gone.mic'), [['default', 'System default'], ['a'.repeat(64), 'Realtek Mic'], ['gone.mic', 'gone.mic (not connected)']]);
  remember([]);
});

test('capture command: default, a chosen device as one --target argument, a custom audioCmd wins, bad ids refused', () => {
  assert.deepEqual(captureCommand('default'), CAPTURE);
  assert.deepEqual(captureCommand('alsa_input.usb-x'), ['pw-record', '--target=alsa_input.usb-x', ...CAPTURE.slice(1)]);
  assert.equal(captureCommand('alsa_input.usb-x', 'parec --raw'), 'parec --raw');
  for (const bad of ['-x', '--target=y', 'a b', 'a;b', '', 'x'.repeat(201), null, 3, {}]) {
    assert.equal(checkMic(bad), null, String(bad));
    assert.deepEqual(captureCommand(bad), CAPTURE);
  }
});

test('micDevice over the control socket: the capture uses it at once, a bad id changes nothing', async () => {
  const { d, c, end } = await daemon();
  try {
    assert.deepEqual(d.voice.cmd, CAPTURE);
    d.voice.start();
    c.send({ cmd: 'set', key: 'micDevice', value: 'alsa_input.usb-Blue_Yeti-00.analog-stereo' });
    await c.until((e) => e.ev === 'settings' && e.values.micDevice === 'alsa_input.usb-Blue_Yeti-00.analog-stereo');
    assert.deepEqual(d.voice.cmd, ['pw-record', '--target=alsa_input.usb-Blue_Yeti-00.analog-stereo', ...CAPTURE.slice(1)]);
    assert.equal(d.voice.starts, 2, 'a running mic restarts on the new device');
    c.send({ cmd: 'set', key: 'micDevice', value: '--target=/dev/x' });
    await c.until((e) => e.ev === 'error' && e.source === 'settings' && /micDevice must be/.test(e.message));
    assert.equal(d.settings.micDevice, 'alsa_input.usb-Blue_Yeti-00.analog-stereo');
    // The app's list (Windows, macOS) reaches the choices of every UI.
    d.mics([{ id: 'b'.repeat(64), label: 'Headset' }]);
    const ev = await c.until((e) => e.ev === 'settings' && e.options.micDevice?.some((o) => o.label === 'Headset'));
    assert.deepEqual(ev.options.micDevice[0], { value: 'default', label: 'System default' });
    const seen = c.events.length;
    c.send({ cmd: 'set', key: 'micDevice', value: 'default' });
    await c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'settings' && e.values.micDevice === 'default');
    assert.deepEqual(d.voice.cmd, CAPTURE);
    d.mics([]);
  } finally { await end(); }
});

// ---- 3. Result limits ----
test('result limits: text, rows and web caps with a note; short results unchanged', () => {
  assert.equal(capText('short'), 'short');
  const long = capText('x'.repeat(30000));
  assert.ok(long.startsWith('x'.repeat(LIMITS.text)));
  assert.match(long, /\[Pilot cut 18000 of 30000 characters here/);
  // No half surrogate pair at the cut.
  const emoji = capText('a'.repeat(LIMITS.text - 1) + '😀'.repeat(10));
  assert.ok(!/[\ud800-\udbff]\n/.test(emoji));
  const table = ['head', ...Array.from({ length: 400 }, (_, i) => `#${i + 1} row`)].join('\n');
  const rows = capRows(table, LIMITS.rows, 1).split('\n');
  assert.equal(rows.length, 1 + 150 + 1);
  assert.equal(rows[150], '#150 row');
  assert.match(rows.at(-1), /cut 250 of 400 rows/);
  assert.equal(capRows('a\nb'), 'a\nb');
  assert.equal(capText(null), '');
});

test('result limits on the real tool paths: windows table, web snapshot and errors', async () => {
  const desk = {
    async windows() { return Array.from({ length: 300 }, (_, i) => ({ app: 'app' + i, title: 't', focused: false, x: 0, y: 0, w: 1, h: 1 })); },
  };
  const page = 'Title: x\n' + 'word '.repeat(10000);
  const web = { snapshot: async () => page, evaluate: async () => { throw new Error('e'.repeat(20000)); } };
  const tools = createTools({ desk, web }).instance._registeredTools;
  const call = async (name, input) => tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
  const list = (await call('windows', {})).content[0].text.split('\n');
  assert.equal(list.length, 151);
  assert.match(list.at(-1), /cut 150 of 300 rows/);
  const snap = (await call('web_snapshot', {})).content[0].text;
  assert.equal(snap.length, LIMITS.web + snap.split('\n').at(-1).length + 1);
  assert.match(snap, /cut 30009 of 50009 characters/);
  const err = await call('web_eval', { js: '1' });
  assert.equal(err.isError, true);
  assert.ok(err.content[0].text.length < LIMITS.text + 200);
});

// ---- 4. Password blackout ----
const white = (w, h) => Buffer.from(jpeg.encode({ width: w, height: h, data: Buffer.alloc(w * h * 4, 255) }, 90).data);
const at = (img, x, y) => img.data[(y * img.width + x) * 4];

test('blackout paints the boxes black (screen pixels times scale) and leaves the rest', async () => {
  const out = jpeg.decode(await blackout(white(200, 100), [{ x: 100, y: 40, w: 100, h: 20 }], 0.5), { useTArray: true });
  assert.ok(at(out, 75, 25) < 30, 'inside is black');
  assert.ok(at(out, 10, 10) > 225 && at(out, 75, 5) > 225 && at(out, 150, 80) > 225, 'outside stays white');
  await assert.rejects(blackout(Buffer.from('not a jpeg'), [{ x: 0, y: 0, w: 1, h: 1 }], 1));
});

test('screenshot: the password field of the last elements table is black (AT-SPI fixture), no field means the raw frame', async () => {
  const fixture = fs.readFileSync(new URL('./fixtures/elements-linux.json', import.meta.url), 'utf8');
  let frame = white(1280, 720);
  const desk = Object.assign(new EventEmitter(), {
    check() {}, env: () => ({}), os: 'linux', own: { SWAYSOCK: '/run/x.sock' },
    exec: async () => JSON.stringify({ nodes: [{ nodes: [{ focused: true, pid: 42, rect: { x: 10, y: 20 }, window_rect: { x: 2, y: 3 } }] }] }),
    size: async () => ({ w: 1920, h: 1080 }), screenshot: async () => frame,
  });
  const tools = createTools({ desk, web: { b: {} } }).instance._registeredTools;
  const call = async (name, input) => tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
  const raw = await call('screenshot', { desktop: 'own' });
  assert.equal(raw.content[0].data, frame.toString('base64'), 'no known password field: the frame as taken');
  const orig = Elements.prototype.script;
  Elements.prototype.script = async function () { return fixture; };
  try { await call('elements_list', { desktop: 'own' }); } finally { Elements.prototype.script = orig; }
  const t0 = performance.now();
  const shot = await call('screenshot', { desktop: 'own' });
  const ms = performance.now() - t0;
  const img = jpeg.decode(Buffer.from(shot.content[0].data, 'base64'), { useTArray: true });
  // The password row: screen y 132..166 (109 + origin 23), scale 1280/1920 -> image y about 88..110.
  assert.ok(at(img, 640, 99) < 30, 'the password field is black');
  assert.ok(at(img, 640, 60) > 225, 'the text field above stays');
  assert.ok(at(img, 640, 140) > 225, 'below stays');
  console.log(`blackout of a 1280x720 frame: ${ms.toFixed(1)} ms`);
  // A frame that cannot be painted is not sent.
  frame = Buffer.from('broken');
  const refused = await call('screenshot', { desktop: 'own' });
  assert.equal(refused.content.length, 1);
  assert.match(refused.content[0].text, /could not hide it/);
});

test('page password boxes map to screen pixels; no running browser means no lookup', async () => {
  const page = { isClosed: () => false, evaluate: async () => ({ boxes: [{ x: 10, y: 20, width: 100, height: 30 }], m: [1000, 800, 1000, 700, 50, 60], visible: true }) };
  const web = { os: 'win32', b: { user: { browser: { isConnected: () => true }, page } } };
  assert.deepEqual(await pageSecretBoxes(web, 'user'), [{ x: 60, y: 180, w: 100, h: 30 }]);
  assert.deepEqual(await pageSecretBoxes(web, 'own'), []);
  assert.deepEqual(await pageSecretBoxes({ os: 'win32', b: {} }, 'user'), []);
  assert.deepEqual(await pageSecretBoxes(undefined, 'user'), []);
  const hidden = { ...page, evaluate: async () => ({ boxes: [{ x: 1, y: 1, width: 1, height: 1 }], m: [1, 1, 1, 1, 0, 0], visible: false }) };
  assert.deepEqual(await pageSecretBoxes({ os: 'win32', b: { user: { browser: { isConnected: () => true }, page: hidden } } }, 'user'), []);
});
