import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Desk, keyArgs, hyprKey, parseFind, ownExec, onPath, program, run, userSession } from '../src/desk.js';
import { pressKeys, typeText } from '../src/type.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-desk-'));

test('keyArgs maps combos to wtype arguments and rejects bad ones', () => {
  assert.deepEqual(keyArgs('Return'), ['-k', 'Return']);
  assert.deepEqual(keyArgs('enter'), ['-k', 'Return']);
  assert.deepEqual(keyArgs('ctrl+shift+t'), ['-M', 'ctrl', '-M', 'shift', '-k', 't', '-m', 'ctrl', '-m', 'shift']);
  assert.deepEqual(keyArgs('super+Return'), ['-M', 'logo', '-k', 'Return', '-m', 'logo']);
  for (const bad of ['', 'ctrl+', '+a', 'ctrl++a', 'hyper+a', 'a;rm', 'x'.repeat(41)]) assert.throws(() => keyArgs(bad));
});

test('parseFind returns centres of words and phrases', () => {
  const head = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
  const row = (line, x, y, w, h, t) => `5\t1\t1\t1\t${line}\t1\t${x}\t${y}\t${w}\t${h}\t90\t${t}`;
  const tsv = [head, row(1, 10, 20, 40, 10, 'echo'), row(1, 60, 20, 80, 10, 'pilot-ok'), row(2, 10, 40, 80, 10, 'pilot-ok'), row(3, 0, 60, 30, 10, 'Save'), row(3, 40, 60, 30, 10, 'As')].join('\n');
  assert.deepEqual(parseFind(tsv, 'PILOT-ok'), [{ x: 100, y: 25, text: 'pilot-ok' }, { x: 50, y: 45, text: 'pilot-ok' }]);
  assert.deepEqual(parseFind(tsv, 'save as'), [{ x: 35, y: 65, text: 'Save As' }]);
  assert.deepEqual(parseFind(tsv, 'nothing'), []);
  assert.deepEqual(parseFind(tsv, '  '), []);
});

test('ownExec hides the command from the sway parser and gives Chrome its own profile', () => {
  const own = { WAYLAND_DISPLAY: 'wayland-2', SWAYSOCK: '/run/user/1000/sway-ipc.sock' };
  const cmd = ownExec('foot -e sh -c "echo a; echo b, c"', own, '/home/user');
  assert.match(cmd, /^exec env -u DISPLAY WAYLAND_DISPLAY=wayland-2 sh -c "\$\(echo [A-Za-z0-9+/=]+ \| base64 -d\)"$/);
  assert.ok(!/[;,]/.test(cmd));
  const b64 = cmd.match(/echo ([A-Za-z0-9+/=]+) \|/)[1];
  assert.equal(Buffer.from(b64, 'base64').toString(), 'foot -e sh -c "echo a; echo b, c"');
  const chrome = Buffer.from(ownExec('google-chrome https://x.com', own).match(/echo (\S+) \|/)[1], 'base64').toString();
  assert.equal(chrome, `google-chrome https://x.com --user-data-dir=${os.homedir()}/.local/state/pilot/chrome --ozone-platform=wayland --remote-debugging-port=9342 --remote-debugging-address=127.0.0.1`);
  // An app or dev instance: its own state folder and port.
  const dev = Buffer.from(ownExec('chromium', own, '/tmp/dev-state', 9542).match(/echo (\S+) \|/)[1], 'base64').toString();
  assert.equal(dev, 'chromium --user-data-dir=/tmp/dev-state/chrome --ozone-platform=wayland --remote-debugging-port=9542 --remote-debugging-address=127.0.0.1');
  // The decoded command really runs through sh like sway would run it.
  const out = execFileSync('sh', ['-c', ownExec('printf "%s;%s" a b', own, '/h').replace(/^exec env -u DISPLAY WAYLAND_DISPLAY=\S+ /, '')], { encoding: 'utf8' });
  assert.equal(out, 'a;b');
});

test('own desktop is down without own.env, and actions say so', async () => {
  const desk = new Desk({ runtime: tmp(), exec: async () => '' });
  await desk.start();
  assert.equal(desk.ownUp, false);
  await assert.rejects(desk.click('own', 1, 1), /not running/);
  await assert.rejects(desk.click('mars', 1, 1), /Unknown desktop/);
  desk.close();
});

// A fake runner for the desktop commands: records calls, answers cursorpos from a script of positions.
function fakePc(positions) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'hyprctl' && args[0] === 'cursorpos') { const p = positions.length > 1 ? positions.shift() : positions[0]; return `${p[0]}, ${p[1]}\n`; }
    if (cmd === 'hyprctl' && args[0] === 'monitors') return JSON.stringify([{ name: 'HDMI-A-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }]);
    if (cmd === 'swaymsg' && args.includes('get_outputs')) return JSON.stringify([{ name: 'HEADLESS-1', active: true, scale: 1, rect: { x: 0, y: 0, width: 1920, height: 1080 } }]);
    if (cmd === 'grim') return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    return '';
  };
  return { calls, exec };
}

test('user desktop: glide event, then hyprctl move and ydotool click', async () => {
  const pc = fakePc([[100, 100]]);
  const desk = new Desk({ runtime: tmp(), exec: pc.exec });
  const cursor = [];
  desk.on('cursor', (c) => cursor.push(c));
  const t = Date.now();
  await desk.click('user', 500, 400);
  assert.ok(Date.now() - t >= 300, 'waits for the glide');
  assert.deepEqual(cursor, [{ desktop: 'user', x: 500, y: 400, phase: 'move' }, { desktop: 'user', x: 500, y: 400, phase: 'click' }]);
  assert.ok(pc.calls.includes('hyprctl dispatch hl.dsp.cursor.move({x=500,y=400})'));
  assert.ok(pc.calls.includes('ydotool click --next-delay 8 0xC0'));
  desk.hideCursor();
  assert.equal(cursor.at(-1).phase, 'hide');
});

test('the user moving the mouse delays the click until the input pauses, and never fails it', async () => {
  // Pilot left the cursor at 500,400; the user drags it around for about 400 ms, then stops at 30,30.
  const t0 = Date.now();
  const calls = [];
  let moveEnd = 0;
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'hyprctl' && args[0] === 'cursorpos') {
      const t = Date.now() - t0;
      if (t < 400) { moveEnd = t; return `${10 + Math.round(t / 5)}, ${10 + Math.round(t / 7)}\n`; }
      return '90, 67\n';
    }
    if (cmd === 'hyprctl' && args[0] === 'monitors') return JSON.stringify([{ name: 'HDMI-A-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }]);
    return '';
  };
  const desk = new Desk({ runtime: tmp(), exec });
  desk.userSet = { x: 500, y: 400 };
  await desk.click('user', 600, 300);
  const clickAt = calls.findIndex((c) => c.startsWith('ydotool'));
  assert.ok(clickAt > 0, 'the click happened');
  assert.ok(Date.now() - t0 >= moveEnd + 350, 'the click came after a 350 ms pause');
  // The pointer went back to where the user left it (90,67), not to the old spot.
  assert.ok(calls.at(-1).includes('cursor.move({x=90,y=67})') || calls.some((c) => c.includes('cursor.move({x=90,y=67})')), calls.join('\n'));
  assert.ok(desk.away >= 0 && desk.away < 500, `borrowed for ${desk.away} ms`);
});

test('a cursor where Pilot left it needs no wait; one the user left alone for 350 ms needs none either', async () => {
  const pc = fakePc([[500, 400]]);
  const desk = new Desk({ runtime: tmp(), exec: pc.exec });
  desk.userSet = { x: 500, y: 400 };
  await desk.quiet();
  assert.ok(desk.waited < 100, `waited ${desk.waited} ms`);
  const still = fakePc([[42, 42]]);
  const d2 = new Desk({ runtime: tmp(), exec: still.exec });
  d2.userSet = { x: 500, y: 400 };
  d2.userSeen = { x: 42, y: 42, at: Date.now() - 2500 };
  await d2.move('user', 700, 300);
  assert.deepEqual(d2.userSet, { x: 700, y: 300 });
});

test('peek writes two alternating 0600 frames and stops its timer when off', async () => {
  const runtime = tmp();
  const pc = fakePc([[0, 0]]);
  const desk = new Desk({ runtime, exec: pc.exec });
  desk.own = { WAYLAND_DISPLAY: 'wayland-9', SWAYSOCK: '/run/x.sock' };
  const frames = [];
  desk.on('peek', (p) => frames.push(p));
  desk.setPeek(true);
  await new Promise((r) => setTimeout(r, 1100));
  desk.setPeek(false);
  assert.equal(desk.peekTimer, null);
  assert.ok(frames.length >= 2);
  assert.deepEqual(frames.slice(0, 2).map((f) => path.basename(f.path)), ['peek-0.jpg', 'peek-1.jpg']);
  assert.deepEqual({ w: frames[0].w, h: frames[0].h, cx: frames[0].cx, cy: frames[0].cy }, { w: 960, h: 540, cx: 480, cy: 270 });
  assert.deepEqual([...fs.readFileSync(frames[0].path)], [0xff, 0xd8, 0xff, 0xd9]);
  assert.equal((fs.statSync(frames[0].path).mode & 0o777).toString(8), '600');
  assert.ok(pc.calls.some((c) => c === 'grim -t jpeg -q 60 -s 0.5 -'));
  const n = frames.length;
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(frames.length, n, 'no frames after off');
});

test('peek errors: one report per run of failures, then peek turns off after 3 in a row', async () => {
  const runtime = tmp();
  let failing = true;
  const exec = async (cmd, args) => {
    if (cmd === 'grim') { if (failing) throw new Error('grim failed: no output'); return Buffer.from([0xff, 0xd8, 0xff, 0xd9]); }
    if (cmd === 'swaymsg' && args.includes('get_outputs')) return JSON.stringify([{ name: 'HEADLESS-1', active: true, scale: 1, rect: { x: 0, y: 0, width: 1920, height: 1080 } }]);
    return '';
  };
  fs.writeFileSync(path.join(runtime, 'own.env'), 'WAYLAND_DISPLAY=wayland-9\nSWAYSOCK=/run/x.sock\n');
  const desk = new Desk({ runtime, exec });
  await desk.refreshOwn();
  const errors = [], ev = [];
  desk.on('error', (m) => errors.push(m));
  desk.on('peekoff', (...a) => ev.push(a));
  desk.on('peek', () => ev.push('frame'));
  // Two failures, one frame, two failures: the run restarts, each run reports once, peek stays on.
  desk.peekTimer = setInterval(() => {}, 60000);
  await desk.peekFrame(); await desk.peekFrame();
  failing = false; await desk.peekFrame(); failing = true;
  await desk.peekFrame(); await desk.peekFrame();
  assert.deepEqual(errors, ['Peek frame failed: grim failed: no output', 'Peek frame failed: grim failed: no output']);
  assert.deepEqual(ev, ['frame']);
  assert.ok(desk.peekTimer);
  // The third failure in a row: peek off, one peekoff with no args, one more report.
  await desk.peekFrame();
  assert.equal(desk.peekTimer, null);
  assert.deepEqual(ev, ['frame', []]);
  assert.equal(errors.length, 3);
  assert.equal(errors[2], 'Peek is off because 3 frames in a row failed.');
  // Turned on again: a new run, reported once more.
  desk.setPeek(true);
  await new Promise((r) => setTimeout(r, 50));
  desk.setPeek(false);
  assert.equal(errors.length, 4);
});

test('hyprKey maps combos to send_key_state mods and key; altgr has none', () => {
  assert.deepEqual(hyprKey('ctrl+shift+t'), { mods: 'CTRL SHIFT', key: 't' });
  assert.deepEqual(hyprKey('enter'), { mods: '', key: 'Return' });
  assert.deepEqual(hyprKey('super+alt+F4'), { mods: 'SUPER ALT', key: 'F4' });
  assert.equal(hyprKey('altgr+e'), null);
  assert.throws(() => hyprKey('ctrl+a"})'));
});

// A fake Hyprland: the user's window 0xa focused, a foot window 0xb; a click at x < 300 focuses 0xb. Records every call.
function fakeHypr({ keyFails = false } = {}) {
  const st = { pos: { x: 900, y: 700 }, active: '0xa', calls: [], monitors: [{ name: 'HDMI-A-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }] };
  const clients = [
    { address: '0xa', class: 'firefox', title: 'User page', at: [600, 0], size: [600, 800], tags: [] },
    { address: '0xb', class: 'foot', title: 'pilot', at: [0, 0], size: [300, 200], tags: ['terminal*'] },
  ];
  const exec = async (cmd, args) => {
    st.calls.push([cmd, ...args].join(' '));
    if (cmd === 'hyprctl') {
      if (args[0] === 'cursorpos') return `${st.pos.x}, ${st.pos.y}`;
      if (args[0] === 'activewindow') return JSON.stringify({ address: st.active });
      if (args[0] === 'clients') return JSON.stringify(clients);
      if (args[0] === 'monitors') return JSON.stringify(st.monitors);
      const m = /cursor\.move\(\{x=(\d+),y=(\d+)\}\)/.exec(args[1]);
      if (m) { st.pos = { x: +m[1], y: +m[2] }; return 'ok'; }
      const f = /focus\(\{window="address:(0x\w+)"\}\)/.exec(args[1]);
      if (f) { st.active = f[1]; st.pos = { x: 5, y: 5 }; return 'ok'; } // a focus change warps the pointer
      if (/send_key_state/.test(args[1])) return keyFails ? 'error: no such window' : 'ok';
      return 'ok';
    }
    if (cmd === 'ydotool' && args[0] === 'click' && st.pos.x < 300) st.active = '0xb';
    return '';
  };
  return { st, exec };
}

test('user click borrows the user pointer, puts it back and gives the focus back; the clicked window becomes the target', async () => {
  const { st, exec } = fakeHypr();
  const desk = new Desk({ runtime: tmp(), exec });
  await desk.click('user', 100, 100);
  assert.deepEqual(st.pos, { x: 900, y: 700 }, 'the user pointer is back');
  assert.equal(st.active, '0xa', 'the user focus is back');
  assert.equal(desk.target, '0xb');
  assert.ok(Number.isInteger(desk.away) && desk.away < 1000);
  const i = st.calls.indexOf('ydotool click --next-delay 8 0xC0');
  assert.equal(st.calls[i - 1], 'hyprctl dispatch hl.dsp.cursor.move({x=100,y=100})');
  assert.deepEqual(st.calls.slice(i + 1, i + 3), ['hyprctl activewindow -j', 'hyprctl dispatch hl.dsp.cursor.move({x=900,y=700})']);
  assert.deepEqual(desk.userSet, { x: 900, y: 700 }, 'the guard expects the user pointer where it was');
  // A right-click keeps the focus on the clicked window, so its menu stays open; the pointer still goes back.
  st.active = '0xa';
  await desk.click('user', 50, 50, { button: 'right' });
  assert.equal(st.active, '0xb');
  assert.deepEqual(st.pos, { x: 900, y: 700 });
});

test('user text: wtype into the target window, then the user focus comes back; no focus change for the user window', async () => {
  const { st, exec } = fakeHypr();
  const desk = new Desk({ runtime: tmp(), exec });
  desk.target = '0xb';
  await desk.type('user', 'καλημέρα -n');
  const seq = st.calls.filter((c) => /focus\(|wtype/.test(c));
  assert.deepEqual(seq, ['hyprctl dispatch hl.dsp.focus({window="address:0xb"})', 'wtype -s 80 -- καλημέρα -n', 'hyprctl dispatch hl.dsp.focus({window="address:0xa"})']);
  assert.equal(st.active, '0xa');
  assert.ok(!st.calls.some((c) => c.startsWith('wl-')), 'the user clipboard is not used');
  // No target yet: the user's focused window, typed without a focus change.
  const b = fakeHypr();
  await new Desk({ runtime: tmp(), exec: b.exec }).type('user', 'x');
  assert.deepEqual(b.st.calls.filter((c) => /focus\(|wtype/.test(c)), ['wtype -s 80 -- x']);
});

test('user key: send_key_state to the target; fallback focuses it, types with wtype and gives the user focus back', async () => {
  const { st, exec } = fakeHypr();
  const desk = new Desk({ runtime: tmp(), exec });
  desk.target = '0xb';
  await desk.key('user', 'ctrl+c');
  assert.ok(st.calls.includes('hyprctl dispatch hl.dsp.send_key_state({mods="CTRL", key="c", state="up", window="address:0xb"})'));
  assert.ok(!st.calls.some((c) => c.startsWith('wtype')));
  const f = fakeHypr({ keyFails: true });
  const d2 = new Desk({ runtime: tmp(), exec: f.exec });
  d2.target = '0xb';
  await d2.key('user', 'Return');
  const tail = f.st.calls.filter((c) => /focus\(|wtype/.test(c));
  assert.deepEqual(tail, ['hyprctl dispatch hl.dsp.focus({window="address:0xb"})', 'wtype -s 80 -k Return -k VoidSymbol', 'hyprctl dispatch hl.dsp.focus({window="address:0xa"})']);
  assert.equal(f.st.active, '0xa');
  // A gone target falls back to the user's focused window.
  desk.target = '0xdead';
  await desk.key('user', 'Escape');
  assert.ok(st.calls.at(-1).includes('window="address:0xa"'));
});

test('focus on the user desktop targets the window by its address', async () => {
  const { st, exec } = fakeHypr();
  const desk = new Desk({ runtime: tmp(), exec });
  const w = await desk.focus('user', 'PILOT');
  assert.equal(w.address, '0xb');
  assert.equal(desk.target, '0xb');
  assert.ok(st.calls.includes('hyprctl dispatch hl.dsp.focus({window="address:0xb"})'));
});

// A folder of stand-in programs, put first on PATH for the test.
function binDir(t, files) {
  const dir = tmp();
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
  const was = process.env.PATH;
  process.env.PATH = `${dir}:${was}`;
  t.after(() => { process.env.PATH = was; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('onPath and program find the program of a launch command like a shell does', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'foot'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x', { mode: 0o644 });
  fs.mkdirSync(path.join(dir, 'kitty'));
  assert.equal(onPath('foot', `/nonexistent:${dir}`), true);
  assert.equal(onPath('notes.txt', dir), false, 'not executable');
  assert.equal(onPath('kitty', dir), false, 'a folder');
  assert.equal(onPath('alacritty', dir), false);
  assert.equal(onPath(path.join(dir, 'foot'), ''), true);
  assert.equal(onPath('foot', ''), false);
  assert.equal(program('  foot -e htop'), 'foot');
  assert.equal(program('GDK_BACKEND=wayland LANG=C kitty --hold'), 'kitty');
  assert.equal(program('/usr/bin/foot'), '/usr/bin/foot');
  // A shell decides these: no check.
  for (const c of ['exec foot', 'cd /tmp && foot', '"/opt/my app/run"', '(foot)', 'A=1']) assert.equal(program(c), null, c);
});

test('launch of a program that is not installed says so and starts nothing; the tool names the terminal on this computer', async (t) => {
  binDir(t, { foot: '#!/bin/sh\n' });
  const calls = [];
  const desk = new Desk({ runtime: tmp(), exec: async (cmd, args) => { calls.push([cmd, ...args]); return cmd === 'swaymsg' && args.includes('get_tree') ? '{"nodes":[]}' : ''; } });
  desk.own = { WAYLAND_DISPLAY: 'wayland-5', SWAYSOCK: '/tmp/s.sock' };
  for (const d of ['own', 'user']) {
    await assert.rejects(desk.launch(d, 'pilot-no-such-terminal-x --hold'), { message: 'pilot-no-such-terminal-x is not installed.' });
    await assert.rejects(desk.launch(d, '/opt/none/kitty'), { message: 'kitty is not installed.' });
  }
  assert.deepEqual(calls, []);
  await desk.launch('user', 'foot -e htop');
  assert.deepEqual(calls.at(-1), ['hyprctl', 'dispatch', 'hl.dsp.exec_cmd("foot -e htop")']);
  assert.equal(desk.terminal(), process.env.PATH.split(':').slice(1).some((d) => onPath('xdg-terminal-exec', d)) ? 'xdg-terminal-exec' : 'foot');
  const { toolDefinitions } = await import('../src/tools.js');
  const launch = toolDefinitions({ desk }).find((x) => x.name === 'launch');
  assert.match(launch.description, new RegExp(`Terminal here: ${desk.terminal()}\\.$`));
  assert.doesNotMatch(toolDefinitions({ desk: {} }).find((x) => x.name === 'launch').description, /Terminal here/);
});

// Real processes: typing (src/type.js) and "delete that" (Desk.backspace) both read the display of the user's session from
// systemd, never from this process, so both reach the same window.
test('typing, key presses and backspace all use the display of the systemd user session', async (t) => {
  const log = path.join(tmp(), 'wtype.log');
  binDir(t, {
    systemctl: '#!/bin/sh\n[ "$1 $2" = "--user show-environment" ] || exit 9\nprintf "HOME=/x\\nWAYLAND_DISPLAY=wayland-9\\nXDG_RUNTIME_DIR=/run/user/4242\\n"\n',
    wtype: `#!/bin/sh\necho "$WAYLAND_DISPLAY $XDG_RUNTIME_DIR $*" >> ${log}\n`,
  });
  const was = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = 'wayland-1';
  t.after(() => { if (was === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = was; });
  assert.deepEqual(await userSession(), { WAYLAND_DISPLAY: 'wayland-9', XDG_RUNTIME_DIR: '/run/user/4242' });
  await typeText('hi');
  await pressKeys(['shift+Return']);
  await new Desk({ runtime: tmp(), exec: run }).backspace(2);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  for (const l of lines) assert.match(l, /^wayland-9 \/run\/user\/4242 /, l);
  assert.match(lines[2], /-k BackSpace -k BackSpace -k VoidSymbol$/);
});

test('backspace with no session known to systemd fails and types nothing; a bad count is refused', async () => {
  const calls = [];
  const desk = new Desk({ runtime: tmp(), exec: async (cmd, args) => { calls.push(cmd); return cmd === 'systemctl' ? 'HOME=/x\nWAYLAND_DISPLAY=$(rm -rf /)\n' : ''; } });
  await assert.rejects(desk.backspace(3), /not known to systemd/);
  assert.deepEqual(calls, ['systemctl']);
  for (const n of [-1, 1.5, 8001, '2']) await assert.rejects(desk.backspace(n), /Bad backspace count/);
  assert.deepEqual(calls, ['systemctl']);
});

// ---- monitors: main screen, per-monitor capture in desktop pixels, hot-plug ----
import { describeMonitors, mainMonitor } from '../src/desk.js';

test('monitors: the main screen is the named one, else the focused one at start, else the one at 0,0', () => {
  const m = [{ name: 'DP-1', x: 1920, y: 0 }, { name: 'HDMI-A-1', x: 0, y: 0 }];
  assert.equal(mainMonitor(m, { setting: 'DP-1', focused: 'HDMI-A-1' }).name, 'DP-1');
  assert.equal(mainMonitor(m, { setting: 'auto', focused: 'DP-1' }).name, 'DP-1');
  assert.equal(mainMonitor(m, { setting: 'auto', focused: null }).name, 'HDMI-A-1');
  assert.equal(mainMonitor(m, { setting: 'GONE-9', focused: 'GONE-8' }).name, 'HDMI-A-1', 'a monitor that is not connected falls back');
  assert.equal(describeMonitors([{ name: 'A', w: 10, h: 5, x: 0, y: 0, scale: 1, main: true }, { name: 'B', w: 4, h: 2, x: 10, y: 0, scale: 2 }]), 'A 10x5 at 0,0 (main); B 4x2 at 10,0 scale 2');
});

test('monitors: screenshot and find_text take a monitor, in desktop pixels; a new monitor shows on the next call; a bad name lists the real ones', async () => {
  const st = { calls: [], mons: [{ name: 'HDMI-A-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0, focused: true }] };
  const exec = async (cmd, args) => {
    st.calls.push([cmd, ...args]);
    if (cmd === 'hyprctl' && args[0] === 'monitors') return JSON.stringify(st.mons);
    if (cmd === 'grim') return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    if (cmd === 'tesseract') return 'level\tpage\tblock\tpar\tline\tword\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t100\t40\t60\t20\t90\tSave\n';
    return '';
  };
  const desk = new Desk({ runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-mon-')), exec });
  await desk.start();
  assert.equal(desk.monitorSummary(), 'HDMI-A-1 1920x1080 at 0,0 (main)');
  st.mons.push({ name: 'DP-1', x: 1920, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 });
  assert.deepEqual((await desk.monitors('user')).map((m) => [m.name, m.x, m.y, m.main]), [['HDMI-A-1', 0, 0, true], ['DP-1', 1920, 0, false]]);
  await desk.screenshot('user', { scale: 0.5, monitor: 'DP-1' });
  assert.deepEqual(st.calls.filter((c) => c[0] === 'grim').at(-1), ['grim', '-t', 'jpeg', '-q', '80', '-s', '0.5', '-g', '1920,0 1920x1080', '-']);
  await desk.screenshot('user', { monitor: 'all' });
  assert.ok(st.calls.filter((c) => c[0] === 'grim').at(-1).includes('0,0 3840x1080'));
  await desk.screenshot('user');
  assert.ok(!st.calls.filter((c) => c[0] === 'grim').at(-1).includes('-g'), 'no monitor: the whole desktop, as before');
  const hits = await desk.findText('user', 'Save', { monitor: 'DP-1' });
  assert.deepEqual(hits.map((h) => [h.x, h.y]), [[1920 + 65, 25]], 'OCR centres are desktop pixels, offset by the monitor');
  await assert.rejects(desk.screenshot('user', { monitor: 'NOPE' }), /No monitor named "NOPE". Monitors: HDMI-A-1 1920x1080 at 0,0 \(main\); DP-1 1920x1080 at 1920,0\./);
  desk.close();
});
