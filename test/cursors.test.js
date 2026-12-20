// The user keeps the mouse: Pilot waits for a pause of the user's input instead of stopping, acts without the pointer where the OS
// allows it, and sees every monitor on Windows and macOS. Windows and macOS run with injected fakes: no real machine ran them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import nutReal from '@nut-tree-fork/nut-js';
import { PAUSE_MS, UserPointer } from '../src/platform/pointer.js';
import { NativeDesk } from '../src/platform/native.js';
import { MAC_ARGS, OsHelper } from '../src/platform/input.js';
import { captureRect, parseMonitors, readMonitors } from '../src/platform/monitors.js';
import { Elements } from '../src/elements.js';
import { Screen } from '../src/screen.js';
import { createTools } from '../src/tools.js';
import { PROMPT } from '../src/agent.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A pointer whose position follows a script of [from ms, x, y].
class Scripted extends UserPointer {
  constructor(steps) { super(); this.t0 = Date.now(); this.steps = steps; }
  async userPos() {
    const t = Date.now() - this.t0;
    const s = [...this.steps].reverse().find(([at]) => t >= at);
    return { x: s[1], y: s[2] };
  }
}

test('quiet: a moving pointer is waited for until it stands still for 350 ms; it never throws', async () => {
  const steps = [[0, 1, 1]];
  for (let t = 50; t <= 600; t += 50) steps.push([t, t, t]);
  const p = new Scripted(steps);
  p.userSet = { x: 500, y: 400 };
  const pos = await p.quiet();
  assert.deepEqual(pos, { x: 600, y: 600 });
  assert.ok(Date.now() - p.t0 >= 600 + PAUSE_MS - 60, `returned after ${Date.now() - p.t0} ms`);
});

test('quiet: no wait when the pointer is where Pilot left it; a key input of the user delays by 350 ms', async () => {
  const p = new Scripted([[0, 5, 5]]);
  p.userSet = { x: 5, y: 5 };
  const t = Date.now();
  await p.quiet();
  assert.ok(Date.now() - t < 100);
  p.userInput({ kind: 'keyboard', at: Date.now() });
  const t1 = Date.now();
  await p.quiet();
  assert.ok(Date.now() - t1 >= PAUSE_MS - 40, `waited ${Date.now() - t1} ms`);
  // Seen alone for a long time: no wait either.
  const q = new Scripted([[0, 9, 9]]);
  q.userSeen = { x: 9, y: 9, at: Date.now() - 1000 };
  const t2 = Date.now();
  await q.quiet();
  assert.ok(Date.now() - t2 < 100);
});

test('borrow takes the pointer for a few ms only, and puts it back where the user is now', async () => {
  const moves = [];
  class Desk extends Scripted {
    async userMove(x, y) { moves.push([x, y]); this.userSet = { x, y }; }
    async active() { return 'w1'; }
    async focusAddr() {}
  }
  const p = new Desk([[0, 70, 80]]);
  p.userSet = { x: 10, y: 10 };      // stale: the user moved to 70,80 since
  await p.borrow({ x: 10, y: 10 }, 300, 200, async () => {});
  assert.deepEqual(moves, [[300, 200], [70, 80]]);
  assert.ok(p.away < 400, `borrowed ${p.away} ms`);
});

// ---- monitors ----
test('parseMonitors: valid lists, repeated names, bad numbers', () => {
  const list = parseMonitors(JSON.stringify([{ name: 'DELL U2720Q', x: -2560, y: 0, w: 2560, h: 1440, scale: 1, primary: false },
    { name: 'DELL U2720Q', x: 0, y: 0, w: 1920, h: 1080, scale: 1.5, primary: true }, { name: '', x: 1920, y: 0, w: 800, h: 600, scale: 2 }]));
  assert.deepEqual(list.map((m) => [m.name, m.x, m.primary]), [['DELL U2720Q', -2560, false], ['DELL U2720Q 2', 0, true], ['Display 3', 1920, false]]);
  assert.deepEqual(parseMonitors(JSON.stringify({ ok: true, monitors: [{ name: 'a/b;c', x: 0, y: 0, w: 10, h: 10 }] })).map((m) => [m.name, m.primary]), [['a-b-c', true]]);
  for (const bad of ['', 'x', '[]', '{"ok":false}', JSON.stringify([{ x: 0, y: 0, w: 0, h: 5 }]), JSON.stringify([{ x: 'a', y: 0, w: 5, h: 5 }]),
    JSON.stringify([{ x: 0, y: 0, w: 99999, h: 5 }])]) assert.equal(parseMonitors(bad), null, bad);
});

test('captureRect: exact argv per OS, data only, a private temp folder that is removed, bad rectangles refused', async () => {
  const seen = [];
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const exec = async (cmd, args) => {
    seen.push([cmd, args]);
    if (cmd === 'powershell.exe') { const a = JSON.parse(Buffer.from(args.at(-1), 'base64').toString()); fs.writeFileSync(a.file, jpg); return '{"ok":true}'; }
    if (cmd === 'screencapture') fs.writeFileSync(args.at(-1), jpg);
    return '';
  };
  assert.deepEqual([...await captureRect('win32', exec, { x: -1920, y: 0, w: 1920, h: 1080 }, { outW: 960, outH: 540, quality: 70 })], [...jpg]);
  const [cmd, args] = seen[0];
  assert.equal(cmd, 'powershell.exe');
  assert.deepEqual(args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.match(args[5], /monitors-win\.ps1$/);
  const data = JSON.parse(Buffer.from(args[7], 'base64').toString());
  assert.deepEqual([data.x, data.y, data.w, data.h, data.outW, data.outH, data.quality], [-1920, 0, 1920, 1080, 960, 540, 70]);
  assert.ok(data.file.startsWith(os.tmpdir()) && !fs.existsSync(data.file), 'the temp file is gone');
  await captureRect('darwin', exec, { x: -2560, y: 10, w: 2560, h: 1440 }, { outW: 1280, outH: 720, quality: 80 });
  assert.deepEqual(seen[1][1].slice(0, 4), ['-x', '-t', 'jpg', '-R']);
  assert.equal(seen[1][1][4], '-2560,10,2560,1440');
  assert.deepEqual(seen[2][1].slice(0, 7), ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '--resampleHeightWidth']);
  assert.deepEqual(seen[2][1].slice(7, 9), ['720', '1280']);
  await assert.rejects(captureRect('win32', exec, { x: 0, y: 0, w: 0, h: 5 }, { outW: 1, outH: 1 }), /Bad capture rectangle/);
  await assert.rejects(captureRect('darwin', exec, { x: 0, y: 0, w: 5, h: 5 }, { outW: NaN, outH: 1 }), /Bad capture rectangle/);
  assert.equal(seen.length, 3, 'a bad rectangle starts no program');
  assert.equal(await readMonitors('win32', async () => { throw new Error('no powershell'); }), null);
});

// A fake nut-js and a two-monitor setup: a 1920x1080 monitor left of the main one (negative position) and the main one.
const TWO = [{ name: 'DISPLAY2', x: -1920, y: 0, w: 1920, h: 1080, scale: 1, primary: false }, { name: 'DISPLAY1', x: 0, y: 0, w: 2560, h: 1440, scale: 1.5, primary: true }];
function fakeNut() {
  const calls = [];
  let pos = { x: 100, y: 100 };
  const nut = {
    Key: nutReal.Key, Button: nutReal.Button, Point: nutReal.Point, providerRegistry: {}, imageToJimp: nutReal.imageToJimp,
    mouse: { config: {}, getPosition: async () => pos, setPosition: async (p) => { pos = { x: p.x, y: p.y }; calls.push(`move ${p.x},${p.y}`); }, click: async () => calls.push('click') },
    keyboard: { config: {}, type: async () => {} }, clipboard: {},
    screen: { width: async () => 2560, height: async () => 1440 },
    getWindows: async () => [{ windowHandle: 7, getTitle: async () => 'Left window', getRegion: async () => ({ left: -1800, top: 50, width: 800, height: 600 }) }],
    getActiveWindow: async () => ({ windowHandle: 7 }),
    Window: class { async focus() { return true; } },
  };
  return { nut, calls };
}
const quietSpawn = () => Object.assign(new EventEmitter(), { stdin: { write() {}, end() {}, on() {} }, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), kill() {} });
function twoMonitors(osName = 'win32') {
  const f = fakeNut();
  const grabs = [];
  const exec = async (cmd, args) => {
    if (cmd === 'powershell.exe' && args.includes('list') || cmd === 'osascript' && args.at(-1)?.includes?.('NSScreen')) return JSON.stringify(osName === 'win32' ? { ok: true, monitors: TWO } : TWO);
    if (cmd === 'powershell.exe') { const a = JSON.parse(Buffer.from(args.at(-1), 'base64').toString()); grabs.push(a); fs.writeFileSync(a.file, Buffer.from([0xff, 0xd8, 0xff, 0xd9])); return '{"ok":true}'; }
    if (cmd === 'screencapture') { grabs.push(args); fs.writeFileSync(args.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9])); return ''; }
    return 'true';
  };
  const helper = new OsHelper({ os: osName, spawn: quietSpawn, exec });
  helper.postClick = async () => false;
  const d = new NativeDesk({ os: osName, nut: f.nut, exec, helper });
  return { d, f, grabs };
}

test('Windows with two monitors: the list, the main screen, capture per monitor in global pixels, and "all"', async () => {
  const { d, grabs } = twoMonitors('win32');
  const list = await d.monitors('user');
  assert.deepEqual(list.map((m) => [m.name, m.x, m.y, m.w, m.h, !!m.main]), [['DISPLAY2', 0, 0, 1920, 1080, false], ['DISPLAY1', 1920, 0, 2560, 1440, true]]);
  assert.deepEqual(await d.size('user'), { w: 4480, h: 1440 });
  assert.match(d.monitorSummary(), /DISPLAY2 1920x1080 at 0,0; DISPLAY1 2560x1440 at 1920,0 scale 1\.5 \(main\)/);
  assert.deepEqual(await d.region('user', undefined), { name: 'DISPLAY1', x: 1920, y: 0, w: 2560, h: 1440 });
  assert.equal((await d.region('user', 'all')).w, 4480);
  await assert.rejects(d.region('user', 'DISPLAY9'), /No monitor named "DISPLAY9"\. Monitors: DISPLAY2/);
  const jpg = await d.screenshot('user', { monitor: 'DISPLAY2', scale: 0.5, quality: 60 });
  assert.equal(jpg[0], 0xff);
  // The left monitor starts at -1920 in the mouse space.
  assert.deepEqual([grabs[0].x, grabs[0].y, grabs[0].w, grabs[0].h, grabs[0].outW, grabs[0].outH, grabs[0].quality], [-1920, 0, 1920, 1080, 960, 540, 60]);
  await d.screenshot('user', { monitor: 'all', scale: 0.25 });
  assert.deepEqual([grabs[1].x, grabs[1].w, grabs[1].outW], [-1920, 4480, 1120]);
  await d.screenshot('user', {});
  assert.deepEqual([grabs[2].x, grabs[2].w], [-1920, 4480], 'no monitor: the whole desktop, as on Linux');
  // The setting mainScreen names another main screen from the next call.
  d.mainScreen = 'DISPLAY2';
  assert.equal((await d.region('user')).name, 'DISPLAY2');
});

test('Windows with two monitors: pointer, windows and clicks use the agent pixels (box at 0,0) and the mouse space (box at -1920,0)', async () => {
  const { d, f } = twoMonitors('win32');
  assert.deepEqual(await d.userPos(), { x: 2020, y: 100 }, 'native 100,100 is 2020,100 in the agent pixels');
  const w = await d.windows('user');
  assert.deepEqual([w[0].x, w[0].y], [120, 50]);
  await d.click('user', 500, 300);
  assert.deepEqual(f.calls, ['move -1420,300', 'click', 'move 100,100']);
});

test('macOS with two monitors: capture by screencapture rectangle and the same monitor names', async () => {
  const { d, grabs } = twoMonitors('darwin');
  assert.equal((await d.monitors('user')).length, 2);
  await d.screenshot('user', { monitor: 'DISPLAY1', scale: 1 });
  assert.equal(grabs[0][4], '0,0,2560,1440');
});

test('a monitor list that cannot be read leaves one monitor "main" and the nut-js grab', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut, exec: async () => { throw new Error('no powershell'); }, helper: Object.assign(new OsHelper({ os: 'win32', spawn: quietSpawn }), { postClick: async () => false }) });
  assert.deepEqual((await d.monitors('user')).map((m) => [m.name, m.main]), [['main', true]]);
  assert.equal(await d.thumbPixels('user'), null);
});

test('screen_frame on two monitors decodes a small capture of the asked monitor', async () => {
  const { default: jpeg } = await import('jpeg-js');
  const px = Buffer.alloc(8 * 8 * 4, 90);
  const small = Buffer.from(jpeg.encode({ width: 8, height: 8, data: px }, 80).data);
  const f = fakeNut();
  const exec = async (cmd, args) => {
    if (cmd === 'powershell.exe' && args.includes('list')) return JSON.stringify({ ok: true, monitors: TWO });
    if (cmd === 'powershell.exe') { fs.writeFileSync(JSON.parse(Buffer.from(args.at(-1), 'base64').toString()).file, small); return '{"ok":true}'; }
    return 'true';
  };
  const d = new NativeDesk({ os: 'win32', nut: f.nut, exec, helper: Object.assign(new OsHelper({ os: 'win32', spawn: quietSpawn }), { postClick: async () => false }) });
  d.screenshot = async () => small;
  const fr = await new Screen({ desk: d }).frame('user', { monitor: 'DISPLAY2' });
  assert.equal(fr.sent, true);
  assert.deepEqual([fr.screen.monitor, fr.screen.w, fr.screen.h], ['DISPLAY2', 1920, 1080]);
});

// ---- clicks without the pointer ----
test('Windows helper: postClick sends "p x y", true on "p 1", false on "p 0", and refuses non-integers', async () => {
  const lines = [];
  let answer = 'p 1';
  const spawn = () => {
    const c = new EventEmitter();
    c.stdin = { write: (s) => { lines.push(s.trim()); queueMicrotask(() => c.stdout.emit('data', `${answer}\r\n`)); }, end() {}, on() {} };
    c.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    c.kill = () => {};
    return c;
  };
  const h = new OsHelper({ os: 'win32', spawn });
  assert.equal(await h.postClick(5, -6), true);
  answer = 'p 0';
  assert.equal(await h.postClick(7, 8), false);
  for (const bad of [[1.5, 2], ['1', 2], [NaN, 0], [0, 1e9]]) assert.equal(await h.postClick(...bad), false);
  assert.deepEqual(lines, ['p 5 -6', 'p 7 8']);
  h.close();
});

test('macOS helper: postClick runs the fixed script with the point as argv; ok:true is true, anything else false', async () => {
  const ran = [];
  let reply = '{"ok":true}';
  const h = new OsHelper({ os: 'darwin', exec: async (cmd, args) => { ran.push([cmd, args]); if (reply === 'throw') throw new Error('x'); return reply; } });
  assert.equal(await h.postClick(10, 20), true);
  assert.deepEqual(ran[0], ['osascript', [...MAC_ARGS.post, '10', '20']]);
  assert.match(MAC_ARGS.post[3], /CGEventPostToPid/);
  reply = '{"ok":false}';
  assert.equal(await h.postClick(1, 2), false);
  reply = 'throw';
  assert.equal(await h.postClick(1, 2), false);
});

test('native click: a posted click lands with no pointer move; one that does not land borrows the pointer', async () => {
  const { d, f } = twoMonitors('win32');
  const ev = [];
  d.on('cursor', (c) => ev.push(c.phase));
  d.osh.postClick = async () => true;
  await d.click('user', 500, 300);
  assert.deepEqual(f.calls, [], 'no pointer move, no click by nut-js');
  assert.deepEqual(ev, ['move', 'click']);
  d.osh.postClick = async () => false;
  ev.length = 0;
  await d.click('user', 500, 300);
  assert.deepEqual(f.calls, ['move -1420,300', 'click', 'move 100,100']);
  assert.deepEqual(ev, ['move', 'click'], 'one glide, not two');
  // Right click and double click never take the posted path.
  d.osh.postClick = async () => { throw new Error('must not be asked'); };
  await d.click('user', 500, 300, { button: 'right' });
});

// ---- accessibility press under a point ----
const listJson = JSON.stringify({ ok: true, app: 'gtk', title: 'Test', elements: [
  { path: '0', role: 'push button', name: 'Big', enabled: true, x: 0, y: 0, w: 400, h: 90, actions: ['click'] },
  { path: '0.1', role: 'push button', name: 'OK', enabled: true, x: 10, y: 10, w: 100, h: 40, actions: ['click'] },
  { path: '0.2', role: 'entry', name: 'Name', enabled: true, x: 10, y: 100, w: 100, h: 40, actions: [], editable: true },
  { path: '0.3', role: 'password text', name: 'Pass', enabled: true, x: 10, y: 150, w: 100, h: 40, actions: [] },
  { path: '0.4', role: 'push button', name: 'Off', enabled: false, x: 10, y: 200, w: 100, h: 40, actions: ['click'] },
] });
function atspiDesk() {
  return { os: 'linux', check() {}, emit() {}, target: null,
    hypr: async (a) => (a === 'activewindow' ? JSON.stringify({ pid: 5, at: [1000, 500], address: '0xa' }) : '[]') };
}
function atspiExec(acts, refuse) {
  return async (cmd, argv) => {
    if (argv[2] === 'probe') return '{"ok":true}';
    if (argv[2] === 'list') return listJson;
    acts.push(JSON.parse(argv[3]));
    return refuse ? '{"ok":false,"code":"refused","error":"The app refused the press."}' : '{"ok":true}';
  };
}

test('pressAt: the smallest pressable element under the point gets an accessibility press; no table, an old table, a password, a disabled or a refusing element give null', async () => {
  const acts = [];
  const els = new Elements({ desk: atspiDesk(), os: 'linux', exec: atspiExec(acts) });
  assert.equal(await els.pressAt('user', 1050, 520), null, 'no list yet');
  await els.list('user');
  const hit = await els.pressAt('user', 1050, 520);
  assert.equal(hit.name, 'OK');
  assert.deepEqual([acts[0].action, acts[0].path, acts[0].pid], ['press', '0.1', 5]);
  assert.equal((await els.pressAt('user', 1050, 610)).name, 'Name', 'a text field takes the focus');
  assert.equal(acts[1].action, 'focus');
  assert.equal(await els.pressAt('user', 1050, 670), null, 'password field');
  assert.equal(await els.pressAt('user', 1050, 720), null, 'disabled element');
  assert.equal((await els.pressAt('user', 1300, 520)).name, 'Big', 'outside the small button the big one');
});

test('pressAt: a refusing app and a table older than 8 s fall back to the pointer', async () => {
  const acts = [];
  const els = new Elements({ desk: atspiDesk(), os: 'linux', exec: atspiExec(acts, true) });
  await els.list('user');
  assert.equal(await els.pressAt('user', 1050, 520), null);
  const ok = new Elements({ desk: atspiDesk(), os: 'linux', exec: atspiExec(acts) });
  await ok.list('user');
  ok.tables.user.at -= 9000;
  assert.equal(await ok.pressAt('user', 1050, 520), null);
  assert.equal(acts.length, 1, 'the old table sent nothing');
});

test('the click tool presses the element under the point with no pointer, and clicks with the pointer otherwise', async () => {
  const acts = [], clicks = [];
  const desk = { ...atspiDesk(), size: async () => ({ w: 3000, h: 2000 }), click: async (...a) => clicks.push(a) };
  const tools = createTools({ desk, onAction: () => {} }).instance._registeredTools;
  const call = async (name, input) => tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
  const orig = Elements.prototype.script;
  Elements.prototype.script = function (op, args, timeout) { this.exec = atspiExec(acts); return orig.call(this, op, args, timeout); };
  try {
    assert.equal((await call('click', { x: 1050, y: 520 })).content[0].text, 'Clicked at 1050,520.', 'no list: a pointer click');
    await call('elements_list', {});
    const r = await call('click', { x: 1050, y: 520 });
    assert.match(r.content[0].text, /^Pressed button "OK" at 1050,520 with no pointer\./);
    assert.equal(clicks.length, 1);
    await call('click', { x: 1050, y: 520, double: true });
    await call('click', { x: 1050, y: 520, button: 'right' });
    assert.equal(clicks.length, 3, 'double and right clicks use the pointer');
  } finally {
    Elements.prototype.script = orig;
  }
});

test('Elements target: the window Pilot last clicked, not the one the user works in now', async () => {
  const seen = [];
  const desk = { ...atspiDesk(), target: '0xb', hypr: async (a) => (a === 'clients' ? JSON.stringify([{ address: '0xb', pid: 99, at: [0, 0] }]) : JSON.stringify({ pid: 5, at: [1000, 500] })) };
  const els = new Elements({ desk, os: 'linux', exec: async (cmd, argv) => { if (argv[2] === 'probe') return '{"ok":true}'; seen.push(JSON.parse(argv[3])); return listJson; } });
  await els.list('user');
  assert.equal(seen[0].pid, 99);
  desk.target = '0xgone';
  await els.list('user');
  assert.equal(seen[1].pid, 5, 'a window that is gone: the focused one');
});

test('the prompt orders the methods: web tools in Pilot\'s Chrome, accessibility, then the screen; the user may use the mouse', () => {
  assert.match(PROMPT, /web_\* tools in Pilot's own Chrome window/);
  assert.match(PROMPT, /open the same URL in Pilot's window/);
  assert.match(PROMPT, /Use the screen \(click, type_text, key\) only for apps that are not a browser/);
  assert.match(PROMPT, /elements_list, then element_act/);
  assert.match(PROMPT, /wait for a short pause of the user/);
  assert.match(PROMPT, /"in the background"/);
});
