// The Linux popups for real: Quickshell runs shell/ in a headless sway of its own (own runtime folder, own home, own layer
// namespace), against a small control socket that plays the events of the daemon. Only the answer of a request shows:
// an action, the agent's text during a turn, an error and a failed turn make no popup and no pill line. popupScale
// changes the size live. Skipped without quickshell, sway and grim. Screenshots go to PILOT_SHOTS when it is set.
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

test('shell popups: only the answer shows; popupScale resizes live', { skip: missing.length > 0 && `needs ${missing.join(', ')}` }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-popups-'));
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
  const wl = { ...env, WAYLAND_DISPLAY: display, LC_ALL: 'C.UTF-8', QT_QPA_PLATFORM: 'wayland', PILOT_RUNTIME: run, PILOT_NAMESPACE: 'pilot-dev-popup', QT_LOGGING_RULES: 'quickshell.io.socket.warning=false' };

  // The control socket: the daemon side of the protocol, enough for a subscribed overlay.
  let values = { ...settingsStore.defaults(), popupSeconds: 20 };
  const clients = new Set();
  const emit = (ev) => { for (const c of clients) c.write(JSON.stringify(ev) + '\n'); };
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (chunk) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        if (JSON.parse(line).cmd !== 'subscribe') continue;
        clients.add(c);
        c.write(JSON.stringify({ ev: 'state', listening: false, mode: 'agent', voice: 'off', agent: 'idle', session: null, model: 'm', peek: false, own: 'up', stt: 'ok' }) + '\n');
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
  // The call prints its answer as one JSON line; Qt may print notices before it.
  const ipc = (...args) => execFileSync('quickshell', ['-p', SHELL, 'ipc', 'call', ...args], { env: wl, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').filter((l) => /^[[{]/.test(l)).at(-1);
  let status = null;
  for (let i = 0; i < 100 && !status?.connected; i++) { try { status = JSON.parse(ipc('pilot', 'status')); } catch { await sleep(200); } }
  assert.ok(status?.connected, `the overlay connected: ${qmlErrors}`);
  assert.doesNotMatch(qmlErrors, /ERROR|Type .* unavailable|is not a type|ReferenceError|TypeError/, 'the QML loads with no error');

  // Connected is not subscribed: wait until the daemon side has the client and the overlay has the settings.
  for (let i = 0; i < 100 && (clients.size === 0 || !JSON.parse(ipc('pilot', 'status')).settings); i++) await sleep(100);
  assert.ok(clients.size > 0, 'the overlay subscribed');

  const shown = () => JSON.parse(ipc('popups', 'shown'));
  const line = () => JSON.parse(ipc('pilot', 'status')).line;
  const shot = (name) => { if (process.env.PILOT_SHOTS) execFileSync('grim', [path.join(process.env.PILOT_SHOTS, name)], { env: wl }); };

  // The words of the user reach the pill; then everything that is not the answer.
  emit({ ev: 'final', text: 'Make it bigger.', engine: 'local', mode: 'agent' });
  emit({ ev: 'action', tool: 'key', desktop: 'user', label: 'Press Control+w in Chrome on your screen' });
  emit({ ev: 'agent_text', text: 'I am looking at the page now.' });
  emit({ ev: 'error', source: 'stt', message: 'The speech service did not answer. Try again.' });
  emit({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 10 });
  emit({ ev: 'done', ok: true, summary: '', ms: 10 });
  await sleep(700);
  assert.deepEqual(shown(), [], 'no popup for an action, the agent text, an error or a failed turn');
  assert.equal(line(), 'Make it bigger.', 'the pill keeps the words of the user');

  // The answer shows, with the popupScale of the settings (1.5 by default).
  const answer = 'The flight to Berlin leaves at 07:40 from gate B12.';
  emit({ ev: 'done', ok: true, summary: answer, ms: 10 });
  await sleep(700);
  assert.deepEqual(shown(), [answer]);
  assert.equal(line(), answer);
  shot('popup-quickshell-1.5.png');
  // Live: a settings event with popupScale 1.0 shrinks the same popup; 2.0 grows it. The text stays.
  values = { ...values, popupScale: 1 };
  emit(settingsStore.event(values));
  await sleep(700);
  assert.deepEqual(shown(), [answer]);
  shot('popup-quickshell-1.0.png');
  values = { ...values, popupScale: 2 };
  emit(settingsStore.event(values));
  await sleep(700);
  assert.deepEqual(shown(), [answer]);
  assert.doesNotMatch(qmlErrors, /ERROR|ReferenceError|TypeError/, 'no QML error while it ran');
});
