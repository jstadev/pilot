// The Linux pill for real: Quickshell runs shell/ in a headless sway of its own (own runtime folder, own home, own layer
// namespace), against a small control socket that plays the events of the daemon. The pill is the 40 px glass circle
// with a voice wave and no text: the bar colour follows the state (idle, listening, working, done, back to idle after 3 s),
// a click opens the panel, the tooltip shows on hover, and the pill setting "active" hides it. Pixels come from grim.
// A headless sway has no pointer, so hover and the click come through the IPC hooks of shell.qml (the same path as the
// Super key shortcut). Skipped without quickshell, sway and grim. Screenshots go to PILOT_SHOTS when it is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as settingsStore from '../src/settings.js';

const have = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };
const missing = ['quickshell', 'sway', 'grim'].filter((b) => !have(b));
const SHELL = path.resolve('shell');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('shell pill: the Orb shows the state, a click opens the panel, the tooltip shows, "active" hides it', { skip: missing.length > 0 && `needs ${missing.join(', ')}`, timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-orb-'));
  const xdg = path.join(dir, 'xdg'), run = path.join(dir, 'run'), home = path.join(dir, 'home');
  for (const d of [xdg, run, home]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'sway.conf'), 'output HEADLESS-1 resolution 1280x720\n');
  const procs = [];
  t.after(() => { for (const p of procs) p.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: process.env.PATH, XDG_RUNTIME_DIR: xdg, HOME: home };

  const sway = spawn('sway', ['-c', path.join(dir, 'sway.conf')], { env: { ...env, WLR_BACKENDS: 'headless', WLR_LIBINPUT_NO_DEVICES: '1', WLR_RENDERER: 'pixman' }, stdio: 'ignore' });
  procs.push(sway);
  let display = null;
  for (let i = 0; i < 100 && !display; i++) { display = fs.readdirSync(xdg).find((f) => /^wayland-\d+$/.test(f)) ?? null; if (!display) await sleep(100); }
  assert.ok(display, 'sway made a wayland socket');
  const wl = { ...env, WAYLAND_DISPLAY: display, LC_ALL: 'C.UTF-8', QT_QPA_PLATFORM: 'wayland', PILOT_RUNTIME: run, PILOT_NAMESPACE: 'pilot-dev-orb', QT_LOGGING_RULES: 'quickshell.io.socket.warning=false' };
  // No answer popups here: the popup now stands above the pill, where this test reads the tooltip.
  let values = { ...settingsStore.defaults(), popups: false };
  const clients = new Set();
  const emit = (ev) => { for (const c of clients) c.write(JSON.stringify(ev) + '\n'); };
  const state = (over = {}) => ({ ev: 'state', listening: false, mode: 'agent', voice: 'off', agent: 'idle', session: null, model: 'm', peek: false, own: 'up', stt: 'ok', ...over });
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (chunk) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        if (JSON.parse(line).cmd !== 'subscribe') continue;
        clients.add(c);
        c.write(JSON.stringify(state()) + '\n');
        c.write(JSON.stringify(settingsStore.event(values)) + '\n');
      }
    });
    c.on('close', () => clients.delete(c));
    c.on('error', () => {});
  });
  await new Promise((r) => server.listen(path.join(run, 'ctl.sock'), r));
  t.after(() => server.close());

  const qs = spawn('quickshell', ['-p', SHELL], { env: wl, stdio: ['ignore', 'ignore', 'pipe'] });
  procs.push(qs);
  let qmlErrors = '';
  qs.stderr.on('data', (d) => { qmlErrors += d; });
  const ipc = (...args) => execFileSync('quickshell', ['-p', SHELL, 'ipc', 'call', ...args], { env: wl, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').filter((l) => /^[[{]/.test(l)).at(-1);
  const status = () => JSON.parse(ipc('pilot', 'status'));
  let st = null;
  for (let i = 0; i < 100 && !st?.connected; i++) { try { st = status(); } catch { await sleep(200); } }
  assert.ok(st?.connected, `the overlay connected: ${qmlErrors}`);
  for (let i = 0; i < 100 && (clients.size === 0 || !status().settings); i++) await sleep(100);
  assert.ok(clients.size > 0, 'the overlay subscribed');
  assert.doesNotMatch(qmlErrors, /ERROR|Type .* unavailable|is not a type|ReferenceError|TypeError/, 'the QML loads with no error');

  // The pill is a 40 px circle at the bottom centre of the output: 14 px margin, 8 px of room for its shadow.
  const CX = 640, CY = 720 - 14 - 8 - 20;
  // The pixels of a region, as a list of [r, g, b] (a PPM has a three-line header, then the raw bytes).
  const region = (x, y, w, h) => {
    const out = execFileSync('grim', ['-g', `${x},${y} ${w}x${h}`, '-t', 'ppm', '-'], { env: wl });
    const body = out.subarray(out.length - w * h * 3);
    return Array.from({ length: w * h }, (_, i) => [...body.subarray(i * 3, i * 3 + 3)]);
  };
  const pixel = (x, y) => region(x, y, 1, 1)[0];
  const shot = (name, wide = false) => {
    if (process.env.PILOT_SHOTS) execFileSync('grim', wide ? ['-g', `${CX - 230},${CY - 420} 460x450`, path.join(process.env.PILOT_SHOTS, name)] : ['-s', '4', '-g', `${CX - 60},${CY - 52} 120x80`, path.join(process.env.PILOT_SHOTS, name)], { env: wl });
  };
  // The bar colour by hue: slate (idle), blue (listening), violet (working), green (done). The middle bar is at the centre.
  const hue = ([r, g, b]) => g > r + 40 && g > b + 15 ? 'green' : r > g + 30 && b > g + 30 ? 'violet'
    : b > r + 50 && b > g + 10 ? 'blue' : Math.abs(r - g) < 25 && Math.abs(g - b) < 40 && r > 60 ? 'slate' : 'other';
  const near = (rgb, name) => hue(rgb) === name;
  const core = () => pixel(CX, CY);
  // The lit height of the middle bar: bright pixels in its column (any state colour).
  const barHeight = () => region(CX, CY - 12, 1, 25).filter((px) => Math.max(...px) > 110).length;
  const until = async (fn, what) => { for (let i = 0; i < 60; i++) { if (fn()) return; await sleep(100); } assert.fail(what + ` (core ${core()})`); };

  // Idle: the bars are slate, there is no text, the pill is shown.
  await until(() => near(core(), 'slate'), 'idle bars slate');
  assert.equal(status().orb, 'idle');
  assert.equal(status().orbTip, 'Idle');
  assert.equal(status().pillShown, true);
  shot('orb-idle.png');

  // Listening: purple, and the bars follow the mic level.
  emit(state({ listening: true, voice: 'ready' }));
  emit({ ev: 'level', rms: 0.2 });
  const quiet = barHeight();
  await until(() => near(core(), 'violet'), 'listening bars purple');
  await sleep(400);
  assert.equal(status().orb, 'listening');
  assert.equal(status().orbTip, 'Listening');
  shot('orb-listening.png');
  // A loud mic makes the middle bar taller than the idle bar.
  emit({ ev: 'level', rms: 0.45 });
  await sleep(300);
  assert.ok(barHeight() > quiet + 2, `the bars follow the voice: ${barHeight()} > ${quiet}`);

  // Working: blue while the agent acts, a wave travels across the bars.
  emit(state({ agent: 'acting' }));
  await until(() => near(core(), 'blue'), 'working bars blue');
  assert.equal(status().orb, 'working');
  shot('orb-working.png');

  // Done: green for about 3 s, then idle. A failed turn shows no state of its own.
  emit(state());
  emit({ ev: 'done', ok: true, summary: 'The flight leaves at 07:40.', ms: 10 });
  await until(() => near(core(), 'green'), 'done bars green');
  assert.equal(status().orb, 'done');
  shot('orb-done.png');
  await until(() => near(core(), 'slate'), 'back to idle after 3 s');
  assert.equal(status().orb, 'idle');
  emit({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 10 });
  await sleep(500);
  assert.equal(status().orb, 'idle', 'a failed turn shows no state');

  // The pill has no text: its pixels at the old text position are the background, not a glyph. The tooltip shows on hover.
  const lit = (px) => px.filter(([r, g, b]) => r + g + b > 30).length;
  const tipArea = () => region(CX - 60, CY - 52, 120, 26);
  assert.equal(lit(tipArea()), 0, 'no tooltip while the pointer is away');
  ipc('pilot', 'hover', 'true');
  await sleep(1200);
  shot('orb-tooltip.png');
  // The tooltip box (a rim and the text) draws above the pill.
  assert.ok(lit(tipArea()) > 40, 'the tooltip shows on hover');

  // The pill opens the panel (the click calls the same toggle); the card takes its place.
  ipc('pilot', 'hover', 'false');
  ipc('pilot', 'toggle');
  await until(() => status().view === 'panel', 'the panel opens');
  await sleep(500);
  shot('orb-panel.png', true);
  ipc('pilot', 'close');
  await until(() => status().view === 'pill', 'the panel closes');

  // The pill setting "active" hides the pill 4 s after the last event while the mic is off and the agent is idle.
  values = { ...values, pill: 'active' };
  emit(settingsStore.event(values));
  await until(() => status().pillShown === false, 'the pill hides in "active" mode');
  emit(state({ listening: true, voice: 'ready' }));
  await until(() => status().pillShown === true, 'the pill shows again when the mic is on');

  assert.doesNotMatch(qmlErrors, /ERROR|ReferenceError|TypeError|Binding loop/, `no QML error while it ran: ${qmlErrors}`);
});
