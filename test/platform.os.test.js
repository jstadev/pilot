// Headless tests of the OS layer added for Pilot 1.0: focused app, permissions with their System Settings links, the watch
// of the user's own input (the user wins), backspace, layout-safe key combos and Unicode typing. Windows and macOS run
// with injected os values and fake runners (the exact argv is asserted, no shell strings); Linux also runs real xprop
// on an Xvfb display when the host has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nutReal from '@nut-tree-fork/nut-js';
import { Desk, hyprMonitors, keyArgs, layoutOf, WTYPE_WAIT, xpropStrings } from '../src/desk.js';
import { pressKeys } from '../src/type.js';
import { MAC_ARGS, OsHelper, parseFocus, PERMISSIONS, WIN_ARGS } from '../src/platform/input.js';
import { NativeDesk, macKeystroke, nutKeys, osCombo } from '../src/platform/native.js';

// A child process: records stdin lines, the test writes its stdout.
function fakeChild() {
  const c = new EventEmitter();
  c.lines = [];
  c.stdin = { write: (s) => { c.lines.push(s.trim()); c.emit('line', s.trim()); }, end() {}, on() {} };
  c.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  c.killed = false;
  c.kill = () => { c.killed = true; };
  c.say = (s) => c.stdout.emit('data', s);
  // The Windows helper answers a posted click ("p x y") with "p 0": no classic control there, the pointer is borrowed.
  c.on('line', (l) => { if (/^p -?\d+ -?\d+$/.test(l)) queueMicrotask(() => c.say('p 0\r\n')); });
  return c;
}

function fakeSpawn() {
  const spawned = [];
  const fn = (cmd, args, opts) => { const c = fakeChild(); spawned.push({ cmd, args, opts, c }); return c; };
  return { fn, spawned };
}

// A Windows helper that answers the clipboard check ("c") with `rich` ("1", "0", or null: no answer).
function clipSpawn(rich) {
  return () => { const c = fakeChild(); c.on('line', (l) => { if (l === 'c' && rich !== null) queueMicrotask(() => c.say(`c ${rich}\r\n`)); }); return c; };
}

// A fake nut-js: records keys; the pointer stays where Pilot put it.
function fakeNut() {
  const calls = [];
  let pos = { x: 500, y: 500 };
  const Key = nutReal.Key;
  const name = (k) => (typeof k === 'number' ? Key[k] : k);
  const nut = {
    Key, Button: nutReal.Button, Point: nutReal.Point, providerRegistry: {},
    mouse: { config: {}, getPosition: async () => pos, setPosition: async (p) => { pos = p; calls.push(`move ${p.x},${p.y}`); }, click: async () => calls.push('click') },
    keyboard: { config: {}, type: async (...a) => { calls.push(`type ${a.map(name).join('+')}`); } },
    clipboard: { getContent: async () => 'old', setContent: async (t) => { calls.push(`clip ${[...t].length}`); } },
    getWindows: async () => [{ windowHandle: 1, getTitle: async () => 'Editor', getRegion: async () => ({ left: 0, top: 0, width: 800, height: 600 }) }],
    getActiveWindow: async () => ({ windowHandle: 1 }),
    screen: { width: async () => 1920, height: async () => 1080 },
    Window: class { async focus() { return true; } },
  };
  return { nut, calls };
}

test('Windows helper: one hidden PowerShell by argv, the script cannot carry user text, focused app parsed', async () => {
  const s = fakeSpawn();
  const h = new OsHelper({ os: 'win32', spawn: s.fn });
  const p = h.focusedApp();
  assert.equal(s.spawned.length, 1);
  const { cmd, args, opts, c } = s.spawned[0];
  assert.equal(cmd, 'powershell.exe');
  assert.deepEqual(args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.shell, undefined);
  const script = Buffer.from(args[5], 'base64').toString('utf16le');
  assert.match(script, /Add-Type/);
  assert.match(script, /& 0x10\) == 0/, 'injected keys are not user input');
  assert.match(script, /& 0x01\) == 0/, 'injected mouse events are not user input');
  assert.deepEqual(c.lines, ['f']);
  c.say('f {"app":"WINWORD","title":"\\u039a\\u03b1\\u03bb\\u03b7\\u03bc\\u03ad\\u03c1\\u03b1 - Word"}\r\n');
  assert.deepEqual(await p, { app: 'WINWORD', title: 'Καλημέρα - Word' });
  // No focused window, and bad lines: null, never a crash.
  const q = h.focusedApp();
  c.say('f null\n');
  assert.equal(await q, null);
  const r = h.focusedApp();
  c.say('garbage\nf {"app":5}\n');
  assert.equal(await r, null);
  assert.equal(s.spawned.length, 1, 'one process serves every request');
  // The helper died: a waiting request gets null.
  const d = h.focusedApp();
  c.emit('exit', 1);
  assert.equal(await d, null);
  h.close();
});

test('parseFocus: strings only, cut to size, empty is null', () => {
  assert.deepEqual(parseFocus('{"app":"a","title":"t"}'), { app: 'a', title: 't' });
  assert.equal(parseFocus('{"app":"","title":""}'), null);
  assert.equal(parseFocus('[1,2]'), null);
  assert.equal(parseFocus('{"app":"a"}'), null);
  assert.equal(parseFocus('nope'), null);
  assert.equal(parseFocus(JSON.stringify({ app: 'x'.repeat(999), title: 'y'.repeat(999) })).app.length, 200);
});

test('macOS: focused app and permissions by fixed osascript argv; exact System Settings links', async () => {
  const ran = [];
  let reply = '';
  const exec = async (cmd, args) => { ran.push([cmd, ...args]); if (reply instanceof Error) throw reply; return reply; };
  const h = new OsHelper({ os: 'darwin', exec, spawn: fakeSpawn().fn });
  reply = '{"app":"Safari","title":"Apple"}\n';
  assert.deepEqual(await h.focusedApp(), { app: 'Safari', title: 'Apple' });
  assert.deepEqual(ran[0], ['osascript', ...MAC_ARGS.focus]);
  assert.match(MAC_ARGS.focus[3], /NSWorkspace.*frontmostApplication/);
  reply = new Error('osascript failed');
  assert.equal(await h.focusedApp(), null);

  reply = '[true,false,0]\n';
  const perms = await h.permissions();
  assert.deepEqual(ran.at(-1), ['osascript', ...MAC_ARGS.perms]);
  assert.deepEqual(perms.map((p) => [p.id, p.granted, p.state, p.url]), [
    ['accessibility', true, 'granted', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
    ['screen', false, 'denied', 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
    ['microphone', false, 'ask', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'],
  ]);
  reply = '[true,true,3]';
  assert.ok((await h.permissions()).every((p) => p.granted));
  reply = '[true,true,2]';
  assert.equal((await h.permissions())[2].state, 'denied');
  // A broken check is "denied", so the user sees the link, never a crash.
  for (const bad of [new Error('osascript failed'), 'not json', '[1]']) {
    reply = bad;
    assert.ok((await h.permissions()).every((p) => p.state === 'denied'), String(bad));
  }
});

// JXA has no bridge for CGPreflightScreenCaptureAccess or AVCaptureDevice: the probe threw and every permission read as
// off. It binds and loads them itself; on a Mac the real osascript must give three typed values.
test('macOS: the permission probe needs no missing JXA bridge and reads three typed values (real osascript on a Mac)', async () => {
  assert.match(MAC_ARGS.perms[3], /ObjC\.bindFunction\("CGPreflightScreenCaptureAccess"/);
  assert.match(MAC_ARGS.perms[3], /NSClassFromString\("AVCaptureDevice"\)/);
  if (process.platform !== 'darwin') return;
  const out = await new Promise((resolve, reject) => execFile('osascript', MAC_ARGS.perms, { timeout: 10000 }, (e, o) => (e ? reject(e) : resolve(o))));
  const v = JSON.parse(out);
  assert.deepEqual(v.map((x) => typeof x), ['boolean', 'boolean', 'number']);
});

test('Windows: the microphone privacy switches by reg.exe argv; any Deny is denied, missing values are allowed', async () => {
  const ran = [];
  let answers = {};
  const exec = async (cmd, args) => {
    ran.push([cmd, ...args]);
    if (!(args[1] in answers)) throw new Error('reg failed: The system was unable to find the specified registry key or value.');
    return `\r\n${args[1]}\r\n    Value    REG_SZ    ${answers[args[1]]}\r\n`;
  };
  const h = new OsHelper({ os: 'win32', exec, spawn: fakeSpawn().fn });
  const key = 'Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';
  let p = await h.permissions();
  assert.deepEqual(ran, [`HKLM\\${key}`, `HKCU\\${key}`, `HKCU\\${key}\\NonPackaged`].map((k) => ['reg', 'query', k, '/v', 'Value']));
  assert.deepEqual(p, [{ ...PERMISSIONS.win32[0], granted: true, state: 'granted' }]);
  assert.equal(p[0].url, 'ms-settings:privacy-microphone');
  answers = { [`HKLM\\${key}`]: 'Allow', [`HKCU\\${key}`]: 'Allow', [`HKCU\\${key}\\NonPackaged`]: 'Deny' };
  p = await h.permissions();
  assert.equal(p[0].state, 'denied');
});

test('the user wins on Windows: a user key stops the agent; user mouse input during Pilot\'s own input does not', async () => {
  const s = fakeSpawn();
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut, helper: new OsHelper({ os: 'win32', spawn: s.fn }) });
  await d.move('user', 10, 10);
  const c = s.spawned[0].c;
  assert.deepEqual(c.lines, ['w1'], 'the watch starts with the first glide');
  // A mouse line right after Pilot moved the pointer is Pilot's own (no injected flag on a warp).
  c.say('i m\n');
  await d.move('user', 20, 20);
  c.say('i k\n');
  const t = Date.now();
  await d.click('user', 30, 30);
  assert.ok(Date.now() - t >= 330, 'the click waited for the key input to pause');
  assert.ok(f.calls.some((x) => x.startsWith('click')), 'and then it went out');
  d.hideCursor();
  assert.deepEqual(c.lines, ['w1', 'p 30 30', 'w0']);
  // After the turn the user's input is no longer watched.
  c.say('i k\n');
  d.close();
  assert.ok(c.killed);
});

test('the user wins on macOS: the watch ignores Pilot\'s own posting; user input stops the next action', async () => {
  const s = fakeSpawn();
  const f = fakeNut();
  const helper = new OsHelper({ os: 'darwin', spawn: s.fn });
  const d = new NativeDesk({ os: 'darwin', nut: f.nut, helper, exec: async () => 'true' });
  await d.move('user', 10, 10);
  const { cmd, args, c } = s.spawned[0];
  assert.deepEqual([cmd, ...args], ['osascript', ...MAC_ARGS.watch]);
  assert.match(args[3], /CGEventSourceSecondsSinceLastEventType\(1, 0xFFFFFFFF\)/);
  c.say('i\n');
  assert.equal(d.userInputAt, null, 'input during the grace after Pilot moved is Pilot\'s own');
  // The user's input after the grace: the next action of the agent does not go out.
  await new Promise((r) => setTimeout(r, 320));
  c.say('i\n');
  const t = Date.now();
  await d.type('user', 'abc');
  assert.ok(Date.now() - t >= 330, 'the typing waited for the input to pause');
  assert.ok(f.calls.some((x) => x.startsWith('type')));
  d.hideCursor();
  assert.equal(helper.mac, null);
  assert.ok(c.killed);
});

test('a dead watch falls back to the pointer check and says so once', async () => {
  const s = fakeSpawn();
  const d = new NativeDesk({ os: 'win32', nut: fakeNut().nut, helper: new OsHelper({ os: 'win32', spawn: s.fn }) });
  const errs = [];
  d.on('error', (m) => errs.push(m));
  await d.move('user', 5, 5);
  s.spawned[0].c.emit('exit', 1);
  assert.deepEqual(errs, ['Pilot cannot watch your keyboard now, so only a mouse move stops the agent.']);
  await d.move('user', 6, 6);
  assert.equal(s.spawned.length, 2, 'the next glide starts a new watch');
  d.close();
});

test('key combos: mod is the OS modifier; macOS sends character keys through the layout by argv', async () => {
  assert.equal(osCombo('mod+shift+t', 'darwin'), 'cmd+shift+t');
  assert.equal(osCombo('mod+v', 'win32'), 'ctrl+v');
  assert.deepEqual(nutKeys('mod+v', 'win32'), ['LeftControl', 'V']);
  assert.deepEqual(nutKeys('mod+v', 'darwin'), ['LeftCmd', 'V']);
  assert.deepEqual(keyArgs('mod+v'), ['-M', 'ctrl', '-k', 'v', '-m', 'ctrl']);
  assert.deepEqual(macKeystroke('cmd+shift+A').slice(4), ['a', 'command down', 'shift down']);
  assert.deepEqual(macKeystroke('ctrl+alt+1').slice(4), ['1', 'control down', 'option down']);
  assert.equal(macKeystroke('cmd+Return'), null);
  assert.equal(macKeystroke('Escape'), null);
  assert.match(macKeystroke('a')[3], /^function run\(argv\)/);
  for (const bad of ['a;rm', 'cmd+"a"', 'mod+', 'x'.repeat(41)]) assert.throws(() => macKeystroke(bad), undefined, bad);

  const ran = [];
  const f = fakeNut();
  const d = new NativeDesk({ os: 'darwin', nut: f.nut, helper: new OsHelper({ os: 'darwin', spawn: fakeSpawn().fn }), exec: async (cmd, args) => { ran.push([cmd, ...args]); return 'true'; } });
  await d.key('user', 'mod+a');
  assert.deepEqual(ran.at(-1).slice(5), ['a', 'command down']);
  assert.ok(!f.calls.some((c) => c.startsWith('type')), 'cmd+a never goes out as key code 0 (cmd+q on AZERTY)');
  await d.key('user', 'cmd+Return');
  assert.ok(f.calls.includes('type LeftCmd+Enter'));
  // Automation not allowed: the steps with the exact link, not the raw error.
  const denied = new NativeDesk({ os: 'darwin', nut: f.nut, helper: new OsHelper({ os: 'darwin', spawn: fakeSpawn().fn }),
    exec: async (cmd, args) => { if (args.length > 4) throw new Error('osascript failed: execution error: Not authorized to send Apple events to System Events. (-1743)'); return 'true'; } });
  await assert.rejects(denied.combo('mod+v'), /System Events.*x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_Automation/);
  d.close();
  denied.close();
});

test('native typing: Greek by Unicode keys, line breaks and tabs as keys, emoji by the clipboard, backspace(n)', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut, helper: new OsHelper({ os: 'win32', spawn: clipSpawn('0') }) });
  await d.write('Γειά\r\nσου\tκόσμε');
  assert.deepEqual(f.calls, ['type Γειά', 'type Enter', 'type σου', 'type Tab', 'type κόσμε']);
  f.calls.length = 0;
  await d.write('ok 👍');
  assert.deepEqual(f.calls, ['clip 4', 'type LeftControl+V', 'clip 3']);
  f.calls.length = 0;
  await d.backspace(3);
  assert.deepEqual(f.calls, ['type Backspace', 'type Backspace', 'type Backspace']);
  f.calls.length = 0;
  await d.backspace(0);
  for (const bad of [-1, 1.5, '3', null, 8001, NaN]) await assert.rejects(d.backspace(bad), /Bad backspace count/, String(bad));
  assert.deepEqual(f.calls, []);
  d.close();
});

test('Linux: backspace is one wtype run with exact argv; bad counts send nothing', async () => {
  const calls = [];
  // The display comes from the systemd user session, the same source as typing (src/type.js).
  const session = 'WAYLAND_DISPLAY=wayland-3\nXDG_RUNTIME_DIR=/run/user/1000\n';
  const desk = new Desk({ runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-p5-')), exec: async (cmd, args) => { calls.push([cmd, ...args]); return cmd === 'systemctl' ? session : ''; } });
  await desk.backspace(2);
  assert.deepEqual(calls, [['systemctl', '--user', 'show-environment'], ['wtype', ...WTYPE_WAIT, '-k', 'BackSpace', '-k', 'BackSpace', '-k', 'VoidSymbol']]);
  for (const bad of [-1, 2.5, '2', 8001]) await assert.rejects(desk.backspace(bad), /Bad backspace count/);
  assert.equal(calls.length, 2);
  assert.deepEqual(await desk.permissions(), []);
});

test('Linux focusedApp: Hyprland, sway and X11 by argv; nothing known or a failure is null', async () => {
  const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-p5-'));
  const calls = [];
  const answer = {};
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); const a = answer[cmd]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a; };
  const sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
  try {
    process.env.HYPRLAND_INSTANCE_SIGNATURE = 'abc_1';
    answer.hyprctl = JSON.stringify({ class: 'firefox', title: 'Καιρός - Mozilla Firefox', address: '0x1' });
    const hy = new Desk({ runtime: rt, exec, session: {} });
    assert.deepEqual(await hy.focusedApp(), { app: 'firefox', title: 'Καιρός - Mozilla Firefox' });
    assert.deepEqual(calls.at(-1), ['hyprctl', 'activewindow', '-j']);
    answer.hyprctl = '{}';
    assert.equal(await hy.focusedApp(), null);
    answer.hyprctl = new Error('hyprctl failed');
    assert.equal(await hy.focusedApp(), null);
  } finally {
    if (sig === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE; else process.env.HYPRLAND_INSTANCE_SIGNATURE = sig;
  }
  const noHypr = (session) => Object.assign(new Desk({ runtime: rt, exec, session }), { env: () => ({}) });
  answer.swaymsg = JSON.stringify({ nodes: [{ nodes: [{ pid: 9, focused: false, name: 'a' }, { pid: 10, focused: true, app_id: 'foot', name: 'vim' }] }] });
  assert.deepEqual(await noHypr({ SWAYSOCK: '/run/user/1000/sway-ipc.1000.5.sock' }).focusedApp(), { app: 'foot', title: 'vim' });
  assert.deepEqual(calls.at(-1), ['swaymsg', '-s', '/run/user/1000/sway-ipc.1000.5.sock', '-r', '-t', 'get_tree']);
  answer.xprop = (args) => (args[0] === '-root' ? '_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007\n' : 'WM_CLASS(STRING) = "navigator", "firefox"\n_NET_WM_NAME(UTF8_STRING) = "Say \\"hi\\""\n');
  assert.deepEqual(await noHypr({ DISPLAY: ':0' }).focusedApp(), { app: 'firefox', title: 'Say "hi"' });
  assert.deepEqual(calls.slice(-2), [['xprop', '-root', '_NET_ACTIVE_WINDOW'], ['xprop', '-id', '0x3a00007', 'WM_CLASS', '_NET_WM_NAME', 'WM_NAME']]);
  // An old X app has only WM_NAME.
  answer.xprop = (args) => (args[0] === '-root' ? '_NET_ACTIVE_WINDOW(CARDINAL) = 2097188\n' : 'WM_CLASS(STRING) = "xterm", "XTerm"\nWM_NAME(STRING) = "bash"\n');
  assert.deepEqual(await noHypr({ DISPLAY: ':0' }).focusedApp(), { app: 'XTerm', title: 'bash' });
  assert.deepEqual(calls.at(-1), ['xprop', '-id', '2097188', 'WM_CLASS', '_NET_WM_NAME', 'WM_NAME']);
  answer.xprop = '_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0\n';
  assert.equal(await noHypr({ DISPLAY: ':0' }).focusedApp(), null);
  // Odd session values are not passed to a program.
  const before = calls.length;
  assert.equal(await noHypr({ SWAYSOCK: 'rel;rm', DISPLAY: '$(x)' }).focusedApp(), null);
  assert.equal(await noHypr({}).focusedApp(), null);
  assert.equal(calls.length, before);
  assert.deepEqual(xpropStrings('WM_CLASS(STRING) = "a", "b"'), ['a', 'b']);
  assert.deepEqual(xpropStrings(undefined), []);
});

// Real round trip: an Xvfb display, a real window with a Greek title, real xprop.
test('Linux focusedApp on a real X11 display (Xvfb)', async (t) => {
  const has = (cmd) => new Promise((r) => execFile('which', [cmd], (e) => r(!e)));
  if (!(await has('Xvfb')) || !(await has('xdotool'))) return t.skip('no Xvfb or xdotool on this host');
  const display = ':95';
  const x = spawn('Xvfb', [display, '-screen', '0', '640x480x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  try {
    const env = { ...process.env, DISPLAY: display };
    const xrun = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { env }, (e, out) => (e ? rej(e) : res(out.trim()))));
    for (let i = 0; i < 50; i++) { if (await xrun('xdpyinfo', []).then(() => true, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
    // A window with a class and a UTF-8 title, set active the way a window manager does.
    const win = spawn('xmessage', ['-name', 'pilotprobe', 'hello'], { env, stdio: 'ignore' });
    try {
      let id = '';
      for (let i = 0; i < 50 && !id; i++) { id = await xrun('xdotool', ['search', '--classname', 'pilotprobe']).catch(() => ''); if (!id) await new Promise((r) => setTimeout(r, 100)); }
      id = id.split('\n')[0];
      assert.ok(id, 'xmessage window found');
      await xrun('xdotool', ['set_window', '--name', 'Καλημέρα κόσμε', id]);
      await xrun('xprop', ['-id', id, '-f', '_NET_WM_NAME', '8u', '-set', '_NET_WM_NAME', 'Καλημέρα κόσμε']);
      await xrun('xprop', ['-root', '-f', '_NET_ACTIVE_WINDOW', '32x', '-set', '_NET_ACTIVE_WINDOW', String(id)]);
      const desk = Object.assign(new Desk({ runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-p5-')), session: { DISPLAY: display } }), { env: () => ({}) });
      const t0 = performance.now();
      const app = await desk.focusedApp();
      const ms = performance.now() - t0;
      assert.deepEqual(app, { app: 'Xmessage', title: 'Καλημέρα κόσμε' });
      t.diagnostic(`focusedApp X11 ${ms.toFixed(1)} ms`);
    } finally {
      win.kill();
    }
  } finally {
    x.kill();
  }
});

test('clipboard: a rich clipboard (image, HTML) stays untouched and the text goes by keys; plain text is pasted and restored', async () => {
  const f = fakeNut();
  const rich = new NativeDesk({ os: 'win32', nut: f.nut, helper: new OsHelper({ os: 'win32', spawn: clipSpawn('1') }) });
  await rich.write('ok 👍');
  assert.deepEqual(f.calls, ['type ok 👍'], 'no clip call: the user image stays');
  rich.close();
  f.calls.length = 0;
  const plain = new NativeDesk({ os: 'win32', nut: f.nut, helper: new OsHelper({ os: 'win32', spawn: clipSpawn('0') }) });
  await plain.write('x'.repeat(250));
  assert.deepEqual(f.calls, ['clip 250', 'type LeftControl+V', 'clip 3']);
  plain.close();
  // Windows script carries the check; macOS asks by fixed argv; a failure or an unknown answer counts as rich.
  assert.match(Buffer.from(WIN_ARGS.at(-1), 'base64').toString('utf16le'), /EnumClipboardFormats/);
  const seen = [];
  const answers = ['false', 'true', new Error('osascript failed')];
  const mac = new OsHelper({ os: 'darwin', exec: async (cmd, args) => { seen.push([cmd, ...args]); const a = answers.shift(); if (a instanceof Error) throw a; return `${a}\n`; } });
  assert.deepEqual([await mac.clipboardRich(), await mac.clipboardRich(), await mac.clipboardRich()], [false, true, true]);
  assert.deepEqual(seen[0], ['osascript', ...MAC_ARGS.clip]);
  assert.match(MAC_ARGS.clip[3], /NSPasteboard/);
});

test('native pressKeys: keys to the focused window with no glide and no focus change; bad input sends nothing', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut, helper: new OsHelper({ os: 'win32', spawn: fakeSpawn().fn }) });
  const cursor = [];
  d.on('cursor', (c) => cursor.push(c));
  await d.pressKeys(['BackSpace', 'BackSpace', 'shift+Return', 'mod+equal', 'ctrl+minus']);
  assert.deepEqual(f.calls, ['type Backspace', 'type Backspace', 'type LeftShift+Enter', 'type LeftControl+Equal', 'type LeftControl+Minus']);
  assert.deepEqual(cursor, []);
  f.calls.length = 0;
  for (const bad of [[], 'BackSpace', null, Array(8001).fill('a'), ['BackSpace', 'ctrl+a"'], ['nokey'], ['hyper+a']]) {
    await assert.rejects(d.pressKeys(bad), /1 to 8000 keys|Bad key combo|Unknown/, JSON.stringify(bad)?.slice(0, 40));
  }
  assert.deepEqual(f.calls, [], 'nothing pressed when one combo is bad');
  d.close();
  // macOS: cmd+= through the layout by argv (System Events), BackSpace by its fixed key code (nut-js).
  const seen = [];
  const m = new NativeDesk({ os: 'darwin', nut: f.nut, exec: async (cmd, args) => { seen.push([cmd, ...args]); return 'true'; }, helper: new OsHelper({ os: 'darwin', spawn: fakeSpawn().fn }) });
  await m.pressKeys(['mod+equal', 'BackSpace']);
  assert.deepEqual(seen.at(-1).slice(0, 3), ['osascript', '-l', 'JavaScript']);
  assert.deepEqual(seen.at(-1).slice(-2), ['=', 'command down']);
  assert.deepEqual(f.calls, ['type Backspace']);
  assert.deepEqual(nutKeys('ctrl+equal', 'win32'), ['LeftControl', 'Equal']);
  assert.deepEqual(nutKeys('cmd+minus', 'darwin'), ['LeftCmd', 'Minus']);
  assert.deepEqual(macKeystroke('cmd+minus').slice(-2), ['-', 'command down']);
});

test('Linux key runs end with VoidSymbol (GTK 3 drops a named key on the last keycode); text runs stay as they were', async () => {
  const runs = [];
  await pressKeys(['BackSpace', 'shift+Return'], { press: async (a) => runs.push(a) });
  assert.deepEqual(runs, [['-k', 'BackSpace', '-M', 'shift', '-k', 'Return', '-m', 'shift', '-k', 'VoidSymbol']]);
  await assert.rejects(pressKeys([]), /1 to 8000/);
  await assert.rejects(pressKeys(['ctrl+a;rm']), /Bad key combo/);
  const calls = [];
  const desk = new Desk({ runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-bp-')), exec: async (cmd, args) => { calls.push([cmd, ...args]); return ''; } });
  desk.own = { WAYLAND_DISPLAY: 'wayland-9', SWAYSOCK: '/run/x.sock' };
  await desk.key('own', 'BackSpace');
  await desk.type('own', 'a\n');
  assert.deepEqual(calls, [['wtype', ...WTYPE_WAIT, '-k', 'BackSpace', '-k', 'VoidSymbol'], ['wtype', ...WTYPE_WAIT, '--', 'a\n']]);
});

test('monitors: scale, rotation and negative positions become one layout box', () => {
  const mons = hyprMonitors([
    { name: 'DP-1', x: -1080, y: 0, width: 1920, height: 1080, scale: 1, transform: 1 },   // turned: 1080 wide, 1920 high
    { name: 'HDMI-A-1', x: 0, y: 0, width: 3840, height: 2160, scale: 2, transform: 0 },    // 4K at scale 2
    { name: 'OFF', x: 5000, y: 0, width: 1920, height: 1080, scale: 1, transform: 0, disabled: true },
  ]);
  assert.deepEqual(mons, [{ name: 'DP-1', x: -1080, y: 0, w: 1080, h: 1920, scale: 1 }, { name: 'HDMI-A-1', x: 0, y: 0, w: 1920, h: 1080, scale: 2 }]);
  assert.deepEqual({ ...layoutOf(mons), monitors: undefined }, { x: -1080, y: 0, w: 3000, h: 1920, monitors: undefined });
  assert.throws(() => layoutOf([]), /No monitor/);
});

test('user desktop on two monitors: the layout is read on each action, points map per monitor, dead corners are refused, focused flag is real', async () => {
  const st = { pos: { x: 100, y: 100 }, calls: [], monitors: [{ name: 'HDMI-A-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }] };
  const exec = async (cmd, args) => {
    st.calls.push([cmd, ...args].join(' '));
    if (cmd !== 'hyprctl') return '';
    if (args[0] === 'monitors') return JSON.stringify(st.monitors);
    if (args[0] === 'cursorpos') return `${st.pos.x}, ${st.pos.y}`;
    if (args[0] === 'activewindow') return JSON.stringify({ address: '0xb' });
    if (args[0] === 'clients') return JSON.stringify([{ address: '0xa', class: 'foot', title: 'a', at: [-1280, 10], size: [600, 400] }, { address: '0xb', class: 'firefox', title: 'b', at: [100, 100], size: [800, 600] }]);
    const m = /cursor\.move\(\{x=(-?\d+),y=(-?\d+)\}\)/.exec(args[1] ?? '');
    if (m) st.pos = { x: +m[1], y: +m[2] };
    return 'ok';
  };
  const desk = new Desk({ runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-bp-')), exec });
  assert.deepEqual(await desk.size('user'), { w: 1920, h: 1080 });
  // A second monitor, left of the first at scale 1.5, plugged in after the first read: the next read sees it.
  st.monitors.push({ name: 'DP-1', x: -1280, y: 0, width: 1920, height: 1200, scale: 1.5, transform: 0 });
  assert.deepEqual(await desk.size('user'), { w: 3200, h: 1080 });
  const list = await desk.windows('user');
  assert.deepEqual(list.map((w) => [w.address, w.x, w.y, w.focused]), [['0xa', 0, 10, false], ['0xb', 1380, 100, true]]);
  // Screen point 300,500 (on DP-1) is layout point -980,500.
  await desk.click('user', 300, 500);
  assert.ok(st.calls.includes('hyprctl dispatch hl.dsp.cursor.move({x=-980,y=500})'), st.calls.filter((c) => /move/.test(c)).join('\n'));
  // DP-1 is 800 high (1200 / 1.5): 300,900 is below it, in the dead corner of the box.
  const n = st.calls.length;
  await assert.rejects(desk.click('user', 300, 900), /on no monitor/);
  assert.ok(!st.calls.slice(n).some((c) => /ydotool|cursor\.move/.test(c)), 'no input in a dead corner');
});
