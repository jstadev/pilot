// Headless tests for src/platform: the per-OS desk, the native desk of Windows and macOS with a fake nut-js (input is
// recorded, not sent), the macOS permission errors, and a real JPEG encode of a screen grab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nutReal from '@nut-tree-fork/nut-js';
import { platform } from '../src/platform/index.js';
import { NativeDesk as RealNativeDesk, nutKeys, PASTE_AT } from '../src/platform/native.js';
import { OsHelper } from '../src/platform/input.js';
import { Desk } from '../src/desk.js';
import { createTools } from '../src/tools.js';

// The OS helper processes (PowerShell, osascript) do not start on a headless host: a spawn that starts nothing.
const quietSpawn = () => Object.assign(new EventEmitter(), { stdin: { write() {}, end() {}, on() {} }, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), kill() {} });
class NativeDesk extends RealNativeDesk {
  constructor(o = {}) {
    const helper = new OsHelper({ os: o.os, spawn: quietSpawn, exec: o.exec });
    helper.clipboardRich = async () => false; // the user's clipboard holds plain text
    helper.postClick = async () => false;     // no classic control under the point: the pointer is borrowed
    super({ helper, ...o });
  }
}

// A fake nut-js. positions: script of pointer positions (the last one stays) until Pilot moves the pointer.
// Windows: handle -> title and region.
function fakeNut({ positions = [[500, 500]], active = 1, clip = 'user clipboard', onClick } = {}) {
  const calls = [];
  const state = { active, clip };
  let pos = null;
  const wins = { 1: ['User editor', { left: 0, top: 0, width: 800, height: 600 }], 2: ['Notepad', { left: 800, top: 0, width: 800, height: 600 }] };
  const Key = { ...nutReal.Key };
  const nut = {
    Key, Button: nutReal.Button, Point: nutReal.Point, providerRegistry: {},
    imageToJimp: nutReal.imageToJimp,
    mouse: {
      config: {},
      getPosition: async () => {
        if (pos) return pos;
        const p = positions.length > 1 ? positions.shift() : positions[0];
        return { x: p[0], y: p[1] };
      },
      setPosition: async (p) => { calls.push(`move ${p.x},${p.y}`); pos = { x: p.x, y: p.y }; },
      click: async (b) => { calls.push(`click ${b}`); onClick?.(state); },
      doubleClick: async (b) => { calls.push(`double ${b}`); },
      pressButton: async (b) => { calls.push(`down ${b}`); },
      releaseButton: async (b) => { calls.push(`up ${b}`); },
      scrollDown: async (n) => { calls.push(`wheel down ${n}`); },
    },
    keyboard: { config: {}, type: async (...a) => { calls.push(`type ${a.map((k) => (typeof k === 'number' ? Key[k] : k)).join('+')}`); } },
    clipboard: {
      getContent: async () => state.clip,
      setContent: async (t) => { calls.push(`clip ${t.length > 20 ? `${t.length} chars` : t}`); state.clip = t; },
    },
    screen: { width: async () => 1920, height: async () => 1080, grab: async () => grab(3840, 2160) },
    getWindows: async () => Object.keys(wins).map((h) => ({ windowHandle: +h, getTitle: async () => wins[h][0], getRegion: async () => wins[h][1] })),
    getActiveWindow: async () => ({ windowHandle: state.active }),
    Window: class { constructor(_, h) { this.h = h; } async focus() { calls.push(`focus ${this.h}`); state.active = this.h; return true; } },
  };
  return { nut, calls, state };
}

// A HiDPI screen grab: BGRA pixels, as libnut returns them.
function grab(w, h) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 100; data[i + 2] = 50; data[i + 3] = 255; }
  return new nutReal.Image(w, h, data, 4, 'grab', 32, w * 4, nutReal.ColorMode.BGR, { scaleX: 2, scaleY: 2 });
}

// Width and height from the SOF0 marker of a JPEG.
function jpegSize(buf) {
  for (let i = 2; i < buf.length - 9; i++) if (buf[i] === 0xff && buf[i + 1] === 0xc0) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
  return null;
}

test('platform: Desk on Linux, NativeDesk on Windows and macOS, an error elsewhere', () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-plat-'));
  const lin = platform({ os: 'linux', runtime });
  assert.ok(lin instanceof Desk);
  assert.equal(lin.os, 'linux');
  assert.equal(lin.ownEnvironment(), 'desktop');
  assert.equal(typeof lin.typeText, 'function');
  assert.equal(typeof lin.paste, 'function');
  for (const o of ['win32', 'darwin']) {
    const d = platform({ os: o, nut: fakeNut().nut });
    assert.ok(d instanceof RealNativeDesk);
    assert.equal(d.os, o);
    assert.equal(d.ownEnvironment(), 'browser');
    assert.equal(d.ownUp, false);
  }
  assert.throws(() => platform({ os: 'freebsd' }), /does not run on freebsd/);
  fs.rmSync(runtime, { recursive: true, force: true });
});

test('nutKeys: combos to nut-js keys per OS, bad combos refused', () => {
  assert.deepEqual(nutKeys('ctrl+shift+t', 'win32'), ['LeftControl', 'LeftShift', 'T']);
  assert.deepEqual(nutKeys('super+Return', 'win32'), ['LeftWin', 'Enter']);
  assert.deepEqual(nutKeys('cmd+v', 'darwin'), ['LeftCmd', 'V']);
  assert.deepEqual(nutKeys('alt+F4', 'win32'), ['LeftAlt', 'F4']);
  assert.deepEqual(nutKeys('pagedown', 'darwin'), ['PageDown']);
  assert.deepEqual(nutKeys('1', 'win32'), ['Num1']);
  for (const k of ['Enter', 'Escape', 'Tab', 'BackSpace', 'space', 'Up', 'Home', 'PageUp', 'Insert', 'Delete']) {
    for (const name of nutKeys(k, 'win32')) assert.equal(typeof nutReal.Key[name], 'number', `${k} -> ${name}`);
  }
  for (const bad of ['', 'ctrl+', 'hyper+a', 'a;rm', 'ctrl++a', 'Foo']) assert.throws(() => nutKeys(bad, 'win32'), undefined, bad);
});

test('native click borrows the user pointer for one moment and gives the pointer and focus back', async () => {
  // The click focuses window 2; the user's window was 1.
  const f = fakeNut({ onClick: (s) => { s.active = 2; } });
  const d = new NativeDesk({ os: 'win32', nut: f.nut });
  const cursor = [];
  d.on('cursor', (c) => cursor.push(c.phase));
  await d.click('user', 900, 300);
  assert.deepEqual(f.calls, ['move 900,300', `click ${nutReal.Button.LEFT}`, 'move 500,500', 'focus 1']);
  assert.deepEqual(cursor, ['move', 'click']);
  assert.equal(d.target, 2, 'keys go to the clicked window');
  assert.ok(d.away >= 0 && d.away < 200, `away ${d.away} ms`);
});

test('native input waits while the user moves the mouse, then borrows the pointer where the user left it', async () => {
  const f = fakeNut({ positions: [[500, 500], [620, 410]] });
  const d = new NativeDesk({ os: 'win32', nut: f.nut });
  await d.click('user', 900, 300);
  assert.deepEqual(f.calls, ['move 900,300', `click ${nutReal.Button.LEFT}`, 'move 620,410']);
  assert.ok(d.waited >= 0);
});

test('native desk: no own desktop, bad input refused, OCR not offered', async () => {
  const d = new NativeDesk({ os: 'darwin', nut: fakeNut().nut, exec: async () => 'true' });
  await assert.rejects(d.click('own', 1, 1), /no second desktop/);
  await assert.rejects(d.click('mars', 1, 1), /Unknown desktop/);
  await assert.rejects(d.click('user', 1, 1, { button: 'side' }), /Bad button/);
  await assert.rejects(d.scroll('user', 'sideways', 1), /Bad direction/);
  await assert.rejects(d.findText('user', 'Save'), /not available/);
  await assert.rejects(d.focusAddr('0x1'), /Bad window id/);
  assert.throws(() => new NativeDesk({ os: 'linux' }), /Windows and macOS/);
  const errs = [];
  let off = false;
  d.on('error', (m) => errs.push(m)).on('peekoff', () => { off = true; });
  d.setPeek(true);
  assert.ok(off && /has none/.test(errs[0]));
});

test('dictation: short text by keys, long text by paste with the user clipboard back after', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut });
  assert.equal(await d.typeText('Καλημέρα, hello', { space: true }), ' Καλημέρα, hello');
  assert.deepEqual(f.calls, ['type  Καλημέρα, hello']);
  f.calls.length = 0;
  const long = 'Γειά σου κόσμε, this is a long text. '.repeat(10).trim();
  assert.ok(long.length >= PASTE_AT);
  await d.typeText(long);
  assert.deepEqual(f.calls, [`clip ${long.length} chars`, 'type LeftControl+V', 'clip user clipboard']);
  assert.equal(f.state.clip, 'user clipboard');
  // An empty clipboard stays as the pasted text: nothing to give back.
  // macOS pastes with cmd+v through the keyboard layout (System Events), so a Dvorak "v" key still pastes.
  const e = fakeNut({ clip: '' });
  const ran = [];
  await new NativeDesk({ os: 'darwin', nut: e.nut, exec: async (cmd, args) => { ran.push([cmd, ...args.slice(4)]); return 'true'; } }).paste(long);
  assert.deepEqual(e.calls, [`clip ${long.length} chars`]);
  assert.deepEqual(ran.at(-1), ['osascript', 'v', 'command down']);
});

test('dictation: one retry, then the real error text', async () => {
  const f = fakeNut();
  let n = 0;
  f.nut.keyboard.type = async () => { n++; throw new Error('SendInput was blocked\nmore'); };
  const d = new NativeDesk({ os: 'win32', nut: f.nut });
  await assert.rejects(d.typeText('hello'), { message: 'Typing into your window failed: SendInput was blocked' });
  assert.equal(n, 2);
  f.nut.keyboard.type = async () => { if (++n === 3) throw new Error('focus changed'); };
  assert.equal(await d.typeText('hello'), 'hello');
  assert.equal(await d.typeText('   '), '');
  await assert.rejects(d.typeText('x'.repeat(8001)), /too long/);
});

test('agent text and keys go to the target window and the user focus comes back', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'win32', nut: f.nut });
  d.target = 2;
  await d.type('user', 'abc');
  assert.deepEqual(f.calls, ['focus 2', 'type abc', 'focus 1']);
  f.calls.length = 0;
  await d.key('user', 'ctrl+s');
  assert.deepEqual(f.calls, ['focus 2', 'type LeftControl+S', 'focus 1']);
  f.calls.length = 0;
  await d.focus('user', 'notepad');
  assert.deepEqual(f.calls, ['focus 2']);
  const list = await d.windows('user');
  assert.deepEqual(list.map((w) => [w.id, w.title, w.focused]), [[1, 'User editor', false], [2, 'Notepad', true]]);
});

test('macOS: a missing permission gives the steps and sends no input; a granted one is checked once', async () => {
  const f = fakeNut();
  const asked = [];
  let ok = false;
  const exec = async (cmd, args) => { asked.push(`${cmd} ${args.at(-1)}`); return ok ? 'true\n' : 'false\n'; };
  const d = new NativeDesk({ os: 'darwin', nut: f.nut, exec });
  await assert.rejects(d.click('user', 10, 10), /no Accessibility permission, so it cannot use the mouse and keyboard\. To give it: open System Settings, then Privacy & Security, then Accessibility, and turn on Pilot\. Then try again\./);
  await assert.rejects(d.screenshot('user'), /no Screen Recording permission.*Then quit Pilot and open it again\./);
  await assert.rejects(d.typeText('hi'), /Typing into your window failed: Pilot has no Accessibility permission/);
  assert.deepEqual(f.calls, []);
  assert.match(asked[0], /^osascript .*AXIsProcessTrusted/);
  assert.match(asked[1], /CGPreflightScreenCaptureAccess/);
  ok = true;
  asked.length = 0;
  await d.typeText('hi');
  await d.typeText('again');
  assert.equal(asked.filter((a) => /AXIsProcessTrusted/.test(a)).length, 1);
  // A failing osascript counts as missing, not as a crash.
  const broken = new NativeDesk({ os: 'darwin', nut: f.nut, exec: async () => { throw new Error('osascript failed'); } });
  await assert.rejects(broken.move('user', 1, 1), /no Accessibility permission/);
  // Windows has no such check.
  await new NativeDesk({ os: 'win32', nut: f.nut, exec: async () => { throw new Error('not called'); } }).typeText('x');
});

test('screenshot: a HiDPI grab becomes a real JPEG at screen size times scale, through the screenshot tool', async () => {
  const f = fakeNut();
  const d = new NativeDesk({ os: 'darwin', nut: f.nut, exec: async () => 'true' });
  const jpg = await d.screenshot('user', { scale: 0.5, quality: 70 });
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
  assert.deepEqual(jpegSize(jpg), { w: 960, h: 540 });
  // The real tool path: tools.js asks the size and the scale and gets the image back.
  const t = createTools({ desk: d, web: {} }).instance._registeredTools;
  const r = await t.screenshot.handler(await t.screenshot.inputSchema.parseAsync({ desktop: 'user' }), {});
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.deepEqual(jpegSize(Buffer.from(r.content[0].data, 'base64')), { w: 1280, h: 720 });
  assert.match(r.content[1].text, /monitor main 1920x1080 at 0,0\. Image 1280x720/);
  // The click tool reaches the native click. The window under the point is a file manager.
  d.windows = async () => [{ app: 'com.apple.finder', title: 'Files', x: 0, y: 0, w: 1920, h: 1080, focused: true }];
  const c = await t.click.handler(await t.click.inputSchema.parseAsync({ desktop: 'user', x: 100, y: 200 }), {});
  assert.equal(c.content[0].text, 'Clicked at 100,200.');
  assert.ok(f.calls.includes('move 100,200'));
});

test('platform passes the instance state folder and CDP ports to the desk on every OS; without them the live defaults stay', () => {
  const ports = { user: 9541, own: 9542 };
  const linux = platform({ os: 'linux', runtime: '/tmp/pilot-dev-run', stateDir: '/tmp/pilot-dev-state', ports });
  assert.deepEqual([linux.stateDir, linux.ports, linux.runtime], ['/tmp/pilot-dev-state', ports, '/tmp/pilot-dev-run']);
  const win = platform({ os: 'win32', nut: {}, stateDir: 'C:\\pilot\\state', ports });
  assert.deepEqual([win.stateDir, win.ports, win.ownEnvironment()], ['C:\\pilot\\state', ports, 'browser']);
  const plain = platform({ os: 'linux', runtime: '/tmp/pilot-dev-run' });
  assert.deepEqual([plain.stateDir, plain.ports], [path.join(os.homedir(), '.local/state/pilot'), { user: 9341, own: 9342 }]);
});
