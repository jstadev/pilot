// The Linux app window for real: Quickshell runs shell/ in a headless sway of its own (own runtime folder, own home, own layer
// namespace), against a small control socket that plays the daemon (it records the commands and answers `set`). A click on the
// pill opens one glass panel: the message capsule, the latest result as a card (only the answer of a request: no action, no
// agent text, no error), earlier results as rows, four live capsules that change a setting with one tap, and All settings with
// a Back arrow. The answer popup types in word by word, at once with typingEffect off. A headless sway has no pointer, so taps
// come through the IPC hooks of shell.qml (the same functions as a tap). Skipped without quickshell, sway and grim.
// Screenshots go to PILOT_SHOTS when it is set.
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

test('shell app window: spotlight, results only, live capsules, All settings, typing popup', { skip: missing.length > 0 && `needs ${missing.join(', ')}`, timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-panel-'));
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
  const wl = { ...env, WAYLAND_DISPLAY: display, LC_ALL: 'C.UTF-8', QT_QPA_PLATFORM: 'wayland', PILOT_RUNTIME: run, PILOT_NAMESPACE: 'pilot-dev-app', QT_LOGGING_RULES: 'quickshell.io.socket.warning=false' };

  let values = { ...settingsStore.defaults(), theme: 'dark', popupSeconds: 20, lang: 'mix' };
  const clients = new Set(), cmds = [];
  const emit = (ev) => { for (const c of clients) c.write(JSON.stringify(ev) + '\n'); };
  const state = (over = {}) => ({ ev: 'state', listening: false, mode: 'agent', voice: 'off', agent: 'idle', session: null, model: 'm', peek: false, own: 'up', stt: 'ok', ...over });
  const server = net.createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (chunk) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        if (msg.cmd === 'subscribe') {
          clients.add(c);
          c.write(JSON.stringify(state()) + '\n');
          c.write(JSON.stringify(settingsStore.event(values)) + '\n');
          continue;
        }
        cmds.push(msg);
        // The daemon side of `set` and `mode`: validate through the real settings table, then broadcast.
        if (msg.cmd === 'set') {
          const r = settingsStore.update(values, msg.key, msg.value);
          if (r.values) { values = r.values; emit(settingsStore.event(values)); }
        } else if (msg.cmd === 'mode') emit(state({ mode: msg.mode }));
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
    .split('\n').filter((l) => /^(true|false|[[{"])/.test(l)).at(-1);
  const status = () => JSON.parse(ipc('pilot', 'status'));
  let st = null;
  for (let i = 0; i < 100 && !st?.connected; i++) { try { st = status(); } catch { await sleep(200); } }
  assert.ok(st?.connected, `the overlay connected: ${qmlErrors}`);
  for (let i = 0; i < 100 && (clients.size === 0 || !status().settings); i++) await sleep(100);
  assert.ok(clients.size > 0, 'the overlay subscribed');
  assert.doesNotMatch(qmlErrors, /ERROR|Type .* unavailable|is not a type|ReferenceError|TypeError|Unable to assign|Cannot read/, 'the QML loads with no error');

  const shot = (name, area) => { if (process.env.PILOT_SHOTS) execFileSync('grim', ['-g', area ?? '380,60 520x660', path.join(process.env.PILOT_SHOTS, name)], { env: wl }); };
  const until = async (fn, what) => { for (let i = 0; i < 60; i++) { if (fn()) return; await sleep(100); } assert.fail(what); };
  const tap = (name) => assert.equal(ipc('pilot', 'tap', name), 'true', `tap ${name}`);
  const sent = (cmd) => cmds.filter((c) => c.cmd === cmd);

  // The pill first: closed, no panel.
  assert.equal(status().view, 'pill');
  shot('app-pill.png', '560,640 160x80');

  // The first spotlight: nothing to show yet, the hint and the capsules are there. Theme dark.
  ipc('pilot', 'open');
  await until(() => status().view === 'panel', 'the panel opens');
  await sleep(500);
  assert.equal(status().results, 0);
  shot('app-empty.png');

  // The user's words and the answer. Anything that is not an answer makes no result: no action, no agent text, no error,
  // no failed turn, no empty answer.
  emit({ ev: 'log', at: Date.now(), kind: 'you', text: 'Φτιάξε το retargeting gadget.' });
  emit({ ev: 'action', tool: 'key', desktop: 'user', label: 'Press Control+w in Chrome on your screen' });
  emit({ ev: 'agent_text', text: 'I am looking at the page now.' });
  emit({ ev: 'log', at: Date.now(), kind: 'error', text: 'The speech service did not answer.' });
  emit({ ev: 'error', source: 'stt', message: 'The speech service did not answer. Try again.' });
  emit({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 10 });
  emit({ ev: 'done', ok: true, summary: '', ms: 10 });
  await sleep(400);
  assert.equal(status().results, 0, 'only the answer of a request is a result');

  // A running request: Stop takes the place of the mic, a shimmer runs over the card.
  emit(state({ agent: 'thinking' }));
  await sleep(700);
  shot('app-running.png');
  tap('stop');
  await until(() => sent('stop').length === 1, 'Stop sends the stop command');
  emit(state());

  // The answer: the latest result in the card, typed in; the request line above it.
  const first = 'Έκλεισα τη σελίδα σύνδεσης. Το retargeting δεν το έφτιαξα, γιατί ξεκινά νέα έξοδα διαφήμισης.';
  emit({ ev: 'done', ok: true, summary: first, ms: 10 });
  await until(() => status().results === 1, 'the answer is a result');
  assert.equal(status().latest, first);
  assert.equal(status().ask, 'Φτιάξε το retargeting gadget.');
  // The card types the answer in word by word and ends complete.
  const steps = [];
  for (let i = 0; i < 40; i++) {
    const c = status().cardShown;
    if (steps.at(-1) !== c) steps.push(c);
    if (c === first) break;
    await sleep(30);
  }
  assert.equal(steps.at(-1), first, 'the card ends with the whole answer');
  assert.ok(steps.length >= 3, `the card typed in steps: ${steps.length}`);
  assert.ok(steps.slice(0, -1).every((p) => first.startsWith(p)), 'each step is a start of the answer');
  await sleep(500);
  shot('app-result.png');
  // Three more results: the card has the newest, the rows at most three earlier ones.
  for (const text of ['Second answer.', 'Third answer.', 'Fourth answer.', 'Fifth answer.']) {
    emit({ ev: 'log', at: Date.now(), kind: 'typed', text: `ask ${text}` });
    emit({ ev: 'done', ok: true, summary: text, ms: 10 });
    await sleep(150);
  }
  await until(() => status().latest === 'Fifth answer.', 'the newest answer is the card');
  assert.equal(status().results, 4, 'the card and three rows');
  await sleep(1500);
  shot('app-rows.png');

  // Run again sends the words of the user that came before the result.
  tap('again');
  await until(() => sent('send').length === 1, 'run again sends');
  assert.equal(sent('send')[0].text, 'ask Fifth answer.');

  // The message capsule sends typed text, as Enter does.
  assert.equal(ipc('pilot', 'send', 'open the mail'), 'true');
  await until(() => sent('send').length === 2, 'the text is sent');
  assert.equal(sent('send')[1].text, 'open the mail');

  // The live capsules: one tap each, the daemon validates, the capsule shows the new value from the next settings event.
  assert.equal(values.voiceReply, true);
  tap('voice');
  await until(() => values.voiceReply === false, 'voice reply off');
  tap('voice');
  await until(() => values.voiceReply === true, 'voice reply on');
    tap('language');
  await until(() => values.lang === 'auto', 'mix -> auto');
  tap('language');
  await until(() => values.lang === 'el', 'auto -> el');
  tap('language');
  await until(() => values.lang === 'mix', 'el -> mix');
  const scale = values.popupScale;
  tap('popup+');
  await until(() => values.popupScale === Number((scale + 0.1).toFixed(1)), 'popup +');
  tap('popup-');
  await until(() => values.popupScale === scale, 'popup -');
  tap('mode');
  await until(() => sent('mode').length === 1 && sent('mode')[0].mode === 'dictate', 'mode dictate');
  await sleep(300);
  assert.equal(status().mode, 'dictate');
  tap('mode');
  await until(() => status().mode === 'agent', 'mode agent');
  // A long press lists every language.
  tap('langlist');
  await sleep(500);
  shot('app-langlist.png');
  assert.doesNotMatch(qmlErrors, /ERROR|ReferenceError|TypeError|Unable to assign|Cannot read/, 'no QML error in the spotlight');

  // All settings: the same panel turns into the list; the search finds rows; Back returns.
  tap('more');
  await until(() => status().view === 'settings', 'All settings');
  await sleep(600);
  shot('app-settings.png', '380,0 520x720');
  ipc('pilot', 'search', 'popup');
  await sleep(500);
  shot('app-settings-search.png', '380,0 520x720');
  ipc('pilot', 'search', '');
  tap('back');
  await until(() => status().view === 'panel', 'Back returns to the spotlight');
  ipc('pilot', 'close');
  await until(() => status().view === 'pill', 'the panel closes to the pill');

  // The Greek UI: the capsule captions and the placeholder in Greek.
  values = { ...values, uiLanguage: 'el' };
  emit(settingsStore.event(values));
  await until(() => status().lang === 'el', 'the UI language is Greek');
  ipc('pilot', 'open');
  await sleep(700);
  shot('app-greek.png');
  ipc('pilot', 'close');
  assert.doesNotMatch(qmlErrors, /ERROR|ReferenceError|TypeError|Unable to assign|Cannot read/, 'no QML error in All settings and Greek');
});

test('shell answer popup: it types in word by word; typingEffect off shows it at once', { skip: missing.length > 0 && `needs ${missing.join(', ')}`, timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-typing-'));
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
  const wl = { ...env, WAYLAND_DISPLAY: display, LC_ALL: 'C.UTF-8', QT_QPA_PLATFORM: 'wayland', PILOT_RUNTIME: run, PILOT_NAMESPACE: 'pilot-dev-app', QT_LOGGING_RULES: 'quickshell.io.socket.warning=false' };

  let values = { ...settingsStore.defaults(), theme: 'dark', popupSeconds: 20, popupScale: 1.5, answerLength: 'detailed' };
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
  const ipc = (...args) => execFileSync('quickshell', ['-p', SHELL, 'ipc', 'call', ...args], { env: wl, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').filter((l) => /^(true|false|null|[[{"])/.test(l)).at(-1);
  let st = null;
  for (let i = 0; i < 100 && !st?.connected; i++) { try { st = JSON.parse(ipc('pilot', 'status')); } catch { await sleep(200); } }
  assert.ok(st?.connected, `the overlay connected: ${qmlErrors}`);
  for (let i = 0; i < 100 && (clients.size === 0 || !JSON.parse(ipc('pilot', 'status')).settings); i++) await sleep(100);
  assert.doesNotMatch(qmlErrors, /ERROR|Type .* unavailable|is not a type|ReferenceError|TypeError/, 'the QML loads with no error');
  const partial = () => JSON.parse(ipc('popups', 'partial'));
  const shown = () => JSON.parse(ipc('popups', 'shown'));
  const shot = (name) => { if (process.env.PILOT_SHOTS) execFileSync('grim', ['-g', '0,500 1280x170', path.join(process.env.PILOT_SHOTS, name)], { env: wl }); };

  // A long answer: it appears in steps, never longer than 1.2 s in all, and ends complete.
  const answer = 'The flight to Berlin leaves at 07:40 from gate B12, so you have time for a coffee before you board the plane and check the seat.';
  emit({ ev: 'done', ok: true, summary: answer, ms: 10 });
  const seen = [];
  const t0 = Date.now();
  let done = null, framed = false, framed2 = false;
  while (Date.now() - t0 < 4000) {
    let p = null;
    try { p = partial(); } catch { /* the call raced the card */ }
    if (typeof p === 'string') { if (seen.at(-1) !== p) seen.push(p); if (p === answer) { done = Date.now() - t0; break; } }
    await sleep(30);
    if (process.env.PILOT_SHOTS && seen.length === 3 && !framed) { framed = true; shot('typing-1.png'); }
    if (process.env.PILOT_SHOTS && seen.length === 7 && !framed2) { framed2 = true; shot('typing-2.png'); }
  }
  assert.equal(done !== null, true, `the text ends complete (${JSON.stringify(seen.slice(-2))})`);
  assert.ok(seen.length >= 3, `the text appeared in steps: ${seen.length}`);
  assert.ok(seen.slice(0, -1).every((p) => answer.startsWith(p) && p.length < answer.length), 'each step is a start of the answer');
  assert.ok(done < 3000, `typing ended in ${done} ms (limit 1.2 s plus the polling)`);
  assert.deepEqual(shown(), [answer], 'the whole answer is in the popup');
  await sleep(500);
  shot('popup-done-1.5.png');

  // typingEffect off: the whole text at once.
  values = { ...values, typingEffect: false };
  emit(settingsStore.event(values));
  await sleep(500);
  const second = 'Everything shows at once.';
  emit({ ev: 'done', ok: true, summary: second, ms: 10 });
  await sleep(250);
  assert.equal(partial(), second, 'no typing effect: the text is whole');
  assert.doesNotMatch(qmlErrors, /ERROR|ReferenceError|TypeError|Unable to assign|Cannot read/, 'no QML error while it ran');
});
