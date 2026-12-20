// The desktop app's parts that run without Electron: the in-process bridge to a real daemon, hotkey and audio helpers,
// and the app prefs file. The windows need Electron and a screen; they are checked by hand on the test machines.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/main.js';
import { connect } from '../app/bridge.js';
import { accelerator, command } from '../app/keys.js';
import { prefs } from '../app/prefs.js';
import { desktopEntry } from '../app/desktop.js';
import { answerMs, basic, BASIC, popupSize, hotkeyFrom, keyLabel, keyName, framer, FRAME, needsSignIn, providerName } from '../app/ui/lib.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-app-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

class FakeAgent extends EventEmitter {
  constructor() { super(); this.sent = []; }
  warm() {}
  send(text) { this.sent.push(text); }
  interrupt() {}
  reset() {}
  close() {}
  get state() { return { agent: 'idle', session: null, model: 'claude-opus-5-5' }; }
}
class FakeDesk extends EventEmitter {
  hypr() { return Promise.resolve(''); }
  start() { return Promise.resolve(); }
  close() {}
  get ownUp() { return false; }
  setPeek() {}
}
class FakeVoice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'off'; this.fed = []; }
  start() { this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  retag() {}
  setLang() {}
  stop() { if (this.listening) { this.listening = false; this.state = 'off'; this.emit('state', 'off'); } }
  feed(frame) { this.fed.push(frame); }
}

async function daemon() {
  const home = tmp();
  return createDaemon({ runtime: path.join(home, 'run'), stateDir: path.join(home, 'state'), settingsFile: path.join(home, 'config.json'),
    // The app's own wiring (app/main.js start): push audio, no Hyprland binds block, the parts given in process.
    bindsFile: null, audio: null, provider: { createAgent: () => new FakeAgent() }, speech: null, platform: null,
    Desk: FakeDesk, Voice: FakeVoice });
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('the bridge subscribes and gets the same events as a socket client', async () => {
  const d = await daemon(), events = [];
  const bridge = connect(d.ipc, (ev) => events.push(ev));
  assert.equal(events[0].ev, 'state');
  assert.equal(events[1].ev, 'settings');
  assert.equal(events[1].values.keys.talk, 'SUPER + ALT + SPACE');
  bridge.send({ cmd: 'send', text: 'open the mail' });
  await tick();
  assert.deepEqual(d.agent.sent, ['open the mail']);
  assert.ok(events.some((e) => e.ev === 'log' && e.kind === 'you' && e.text === 'open the mail'));
  bridge.send(command('talk', null));
  assert.equal(events.at(-1).ev, 'state');
  assert.equal(events.at(-1).listening, true);
  // Push mode: the pill's microphone frames reach the voice.
  d.feed(new Int16Array(FRAME));
  assert.equal(d.voice.fed.length, 1);
  bridge.close();
  await d.close();
});

test('the bridge refuses bad commands with an ipc error, like the socket', async () => {
  const d = await daemon(), events = [];
  const bridge = connect(d.ipc, (ev) => events.push(ev));
  bridge.send({ cmd: 'send', text: '' });
  bridge.send({ cmd: 'format-disk' });
  bridge.send({ cmd: 'set', key: 'popupSeconds', value: 99 });
  assert.deepEqual(events.slice(-3).map((e) => [e.ev, e.source]), [['error', 'ipc'], ['error', 'ipc'], ['error', 'settings']]);
  assert.deepEqual(d.agent.sent, []);
  bridge.close();
  bridge.send({ cmd: 'status' });
  assert.equal(events.length, 5);
  await d.close();
});

test('panel warm starts the current provider without a turn, reset or microphone access', async (t) => {
  const d = await daemon(), events = [];
  const bridge = connect(d.ipc, (ev) => events.push(ev));
  t.after(async () => { bridge.close(); await d.close(); });
  const warm = t.mock.method(d.agent, 'warm'), reset = t.mock.method(d.agent, 'reset');
  bridge.send({ cmd: 'warm', provider: 'codex' });
  assert.equal(events.at(-1).source, 'ipc');
  await Promise.resolve();
  assert.equal(warm.mock.callCount(), 0);
  bridge.send({ cmd: 'warm' });
  await Promise.resolve();
  assert.equal(warm.mock.callCount(), 1);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual(d.agent.sent, []);
  assert.equal(d.state().listening, false);
  assert.deepEqual(d.log, []);
});

test('the control socket keeps working beside the bridge (real socket round trip)', async () => {
  const d = await daemon(), events = [];
  const bridge = connect(d.ipc, (ev) => events.push(ev));
  const sock = net.connect(path.join(d.ipc.dir, 'ctl.sock'));
  await new Promise((r) => sock.on('connect', r));
  sock.write(JSON.stringify({ cmd: 'set', key: 'popupSeconds', value: 7 }) + '\n');
  for (let i = 0; i < 100 && !events.some((e) => e.ev === 'settings' && e.values.popupSeconds === 7); i++) await tick();
  assert.ok(events.some((e) => e.ev === 'settings' && e.values.popupSeconds === 7), 'the bridge sees a change made over the socket');
  sock.destroy();
  bridge.close();
  await d.close();
});

test('hotkeys become Electron accelerators', () => {
  assert.equal(accelerator('SUPER + ALT + SPACE'), 'Super+Alt+Space');
  assert.equal(accelerator('CTRL + SHIFT + PAGE_UP'), 'Control+Shift+PageUp');
  assert.equal(accelerator('ALT + GRAVE'), 'Alt+`');
  assert.equal(accelerator('SUPER + F12'), 'Super+F12');
});

test('hotkeys are toggles: the same key stops, the other mode key switches the mode and keeps listening', async () => {
  const d = await daemon(), states = [];
  const bridge = connect(d.ipc, (ev) => { if (ev.ev === 'state') states.push(ev); });
  const press = (name) => bridge.send(command(name, states.at(-1)));
  const now = () => [states.at(-1).listening, states.at(-1).mode];
  press('talk');
  assert.deepEqual(now(), [true, 'agent']);
  press('dictate');
  assert.deepEqual(now(), [true, 'dictate'], 'dictate while agent listens: switch, no stop');
  press('talk');
  assert.deepEqual(now(), [true, 'agent']);
  press('talk');
  assert.deepEqual(now(), [false, 'agent'], 'the same key again stops');
  press('dictate');
  assert.deepEqual(now(), [true, 'dictate']);
  press('stop');
  assert.equal(states.at(-1).listening, false);
  press('peek');
  assert.equal(states.at(-1).peek, true);
  assert.equal(command('unknown', null), null);
  bridge.close();
  await d.close();
});

test('the shortcut recorder turns key presses into settings hotkeys', () => {
  assert.equal(hotkeyFrom({ code: 'KeyT', metaKey: true, altKey: true }), 'SUPER + ALT + T');
  assert.equal(hotkeyFrom({ code: 'Space', ctrlKey: true, shiftKey: true }), 'CTRL + SHIFT + SPACE');
  assert.equal(hotkeyFrom({ code: 'KeyT' }), null, 'a key without a mod');
  assert.equal(hotkeyFrom({ code: 'AltLeft', altKey: true }), null, 'only a mod so far');
  assert.equal(keyName('NumpadEnter'), null);
  assert.equal(keyLabel('SUPER + ALT + PAGE_UP'), 'Super+Alt+Page_up');
});

test('popup time: popupSeconds from the moment it shows, plus 1 s per 15 words', () => {
  const words = (n) => Array.from({ length: n }, () => 'word').join(' ');
  assert.equal(answerMs(words(1), 5), 5067);
  assert.equal(answerMs(words(15), 5), 6000);
  assert.equal(answerMs(words(45), 5), 8000);
  assert.equal(answerMs('  ', 5), 5000, 'only blanks count no word');
  assert.equal(answerMs('Έκλεισα τη σελίδα σύνδεσης που άνοιξα κατά λάθος.', 2), 2533);
  assert.deepEqual([popupSize(1), popupSize(1.5), popupSize(2)], [{ width: 536, height: 260 }, { width: 804, height: 390 }, { width: 1072, height: 520 }]);
});

test('the microphone framer makes 16 kHz Int16 frames from 48 kHz floats', () => {
  const f = framer(48000), frames = [];
  // 100 ms of a 440 Hz sine at 48 kHz, in odd block sizes like the audio thread gives.
  const sine = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  for (let at = 0; at < sine.length; at += 128) frames.push(...f.push(sine.subarray(at, at + 128)));
  assert.equal(frames.length, 5); // 1600 samples at 16 kHz
  assert.ok(frames.every((fr) => fr instanceof Int16Array && fr.length === FRAME));
  const peak = Math.max(...frames.flatMap((fr) => [...fr].map(Math.abs)));
  assert.ok(peak > 15000 && peak < 16500, `peak ${peak}`);
  // Full scale and beyond clip to the Int16 range; 16 kHz input passes through.
  const g = framer(16000).push(new Float32Array(FRAME).fill(2));
  assert.equal(g[0][0], 32767);
  assert.equal(framer(16000).push(new Float32Array(FRAME).fill(-1))[0][5], -32768);
});

test('prefs keep values across a reload in a 0600 file and survive a broken file', () => {
  const file = path.join(tmp(), 'sub', 'app.json');
  const p = prefs(file);
  assert.equal(p.get('pos.pill'), null);
  p.set('pos.pill', { x: 10, y: 900 });
  p.set('firstRunDone', true);
  assert.deepEqual(prefs(file).get('pos.pill'), { x: 10, y: 900 });
  assert.equal(prefs(file).get('firstRunDone'), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, '{broken');
  assert.equal(prefs(file).get('firstRunDone'), null);
});

test('a not signed in agent leads to the sign-in step, other text does not', () => {
  assert.equal(needsSignIn({ ev: 'agent_text', text: 'Not logged in · Please run /login' }), true);
  assert.equal(needsSignIn({ ev: 'done', ok: true, summary: 'Not logged in · Please run /login' }), true);
  assert.equal(needsSignIn({ ev: 'error', source: 'agent', message: 'Claude stopped: API Error: 401 {"type":"error"}' }), true);
  assert.equal(needsSignIn({ ev: 'done', ok: false, summary: 'Failed with 401 Unauthorized' }), true);
  assert.equal(needsSignIn({ ev: 'log', kind: 'error', text: 'Claude stopped: Invalid API key' }), true);
  assert.equal(needsSignIn({ ev: 'log', kind: 'claude', text: 'OAuth token has expired.' }), true);
  // An answer about HTTP codes, the user's own words and other sources stay as they are.
  assert.equal(needsSignIn({ ev: 'done', ok: true, summary: 'Code 401 means the request has no valid login.' }), false);
  assert.equal(needsSignIn({ ev: 'log', kind: 'you', text: 'why do I get not logged in on the site' }), false);
  assert.equal(needsSignIn({ ev: 'error', source: 'stt', message: 'HTTP 401' }), false);
  assert.equal(needsSignIn({ ev: 'done', ok: false, summary: null }), false);
  assert.equal(needsSignIn({ ev: 'state', agent: 'idle' }), false);
});

test('UI text names the provider, or the agent while no provider is set', () => {
  assert.equal(providerName({ provider: 'claude' }), 'Claude');
  assert.equal(providerName({ provider: 'codex' }), 'ChatGPT');
  assert.equal(providerName({ lang: 'mix' }), null);
  assert.equal(providerName(undefined), null);
  const ui = fs.readFileSync(new URL('../app/ui/app.js', import.meta.url), 'utf8');
  // "Claude" appears only as a provider choice of the sign-in step.
  assert.deepEqual(ui.split('\n').filter((l) => /'Claude'/.test(l)).length, 1);
});

// WCAG 2.x contrast of the two palettes in style.css. Glass is translucent: it is checked over a black and a white
// desktop, and the worse ratio counts.
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
function colour(v) {
  if (v.startsWith('#')) return [...hex(v.length === 4 ? '#' + [...v.slice(1)].map((x) => x + x).join('') : v), 1];
  const m = v.match(/rgba?\(([^)]+)\)/);
  const [r, g, b, a = 1] = m[1].split(',').map(Number);
  return [r, g, b, a];
}
const over = ([r, g, b, a], [R, G, B]) => [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)];
const lum = (rgb) => rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
  .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
function palettes() {
  const css = fs.readFileSync(new URL('../app/ui/style.css', import.meta.url), 'utf8');
  const vars = (block) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const dark = vars(css.match(/:root \{([^}]+)\}/)[1]);
  const light = { ...dark, ...vars(css.match(/prefers-color-scheme: light\) \{\s*:root \{([^}]+)\}/)[1]) };
  return { dark, light };
}

test('both palettes pass WCAG AA for every text and background pair', (t) => {
  const { dark, light } = palettes();
  for (const [name, p] of Object.entries({ dark, light })) {
    const c = (k) => colour(p[k]);
    const solid = c('solid');
    // Each background as the user sees it: glass over a black or a white desktop, tints over their card.
    const grounds = {
      solid: [solid], glass: [over(c('glass'), [0, 0, 0]), over(c('glass'), [255, 255, 255])],
      'accent-soft': [over(c('accent-soft'), solid), over(c('accent-soft'), over(c('glass'), [255, 255, 255])), over(c('accent-soft'), over(c('glass'), [0, 0, 0]))],
      field: [over(c('field'), solid)], 'accent-fill': [c('accent-fill')],
    };
    const pairs = [['text', 'solid'], ['text', 'glass'], ['dim', 'solid'], ['dim', 'glass'], ['faint', 'solid'], ['faint', 'glass'],
      ['accent', 'solid'], ['accent', 'glass'], ['accent', 'accent-soft'], ['error', 'solid'], ['error', 'glass'], ['ok', 'solid'],
      ['text', 'accent-soft'], ['dim', 'field'], ['on-accent', 'accent-fill']];
    for (const [fg, bg] of pairs) {
      const r = Math.min(...grounds[bg].map((g) => ratio(c(fg), g)));
      t.diagnostic(`${name} ${fg} on ${bg}: ${r.toFixed(2)}`);
      assert.ok(r >= 4.5, `${name}: ${fg} on ${bg} is ${r.toFixed(2)}, AA needs 4.5`);
    }
  }
  // The agent cursor sits on any page: its fill needs 3:1 (graphics) on white and black, its chip text 4.5:1.
  const cur = colour(dark.cursor), chip = colour(dark['cursor-chip']);
  for (const [what, r, min] of [['cursor on white', ratio(cur, [255, 255, 255]), 3], ['cursor on black', ratio(cur, [0, 0, 0]), 3],
    ['chip text', ratio([255, 255, 255], chip), 4.5]]) {
    t.diagnostic(`${what}: ${r.toFixed(2)}`);
    assert.ok(r >= min, `${what} is ${r.toFixed(2)}`);
  }
});

test('the Linux desktop entry: written once for the portal, not over a packaged one, refused for odd input', () => {
  const home = tmp(), sys = tmp(), opts = { id: 'pilot-dev', name: 'Pilot-dev', exec: '/opt/My Apps/pilot.AppImage', dataHome: home, dataDirs: [sys] };
  const file = desktopEntry(opts);
  assert.equal(file, path.join(home, 'applications', 'pilot-dev.desktop'));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^Exec="\/opt\/My Apps\/pilot.AppImage"$/m);
  assert.match(text, /^StartupWMClass=pilot-dev$/m);
  assert.equal(desktopEntry(opts), null, 'the same entry is not written again');
  assert.equal(desktopEntry({ ...opts, exec: '/new/pilot' }), file, 'a moved AppImage gets a new Exec line');
  fs.mkdirSync(path.join(sys, 'applications'));
  fs.writeFileSync(path.join(sys, 'applications', 'pilot.desktop'), '[Desktop Entry]\n');
  assert.equal(desktopEntry({ ...opts, id: 'pilot' }), null, 'the package installed one');
  assert.equal(fs.existsSync(path.join(home, 'applications', 'pilot.desktop')), false);
  assert.equal(desktopEntry({ ...opts, exec: '/tmp/$(rm -rf ~)/pilot' }), null);
  assert.equal(desktopEntry({ ...opts, id: '../evil' }), null);
});

test('the app lets the platform part pick the desk of the OS (no Linux Desk class on Windows or macOS)', () => {
  const src = fs.readFileSync(new URL('../app/main.js', import.meta.url), 'utf8');
  const call = src.slice(src.indexOf('createDaemon({'), src.indexOf('bridge = connect('));
  assert.ok(call.length > 0 && !/\bDesk\b/.test(call), 'createDaemon gets no Desk');
  assert.ok(!/from '\.\.\/src\/desk\.js'/.test(src));
});

test('the Linux platform desk can type and press keys for dictation', async () => {
  const { platform } = await import('../src/platform/index.js');
  const d = platform({ os: 'linux', runtime: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-desk-')) });
  assert.equal(typeof d.typeText, 'function');
  assert.equal(d.os, 'linux');
});

test('the settings window shows the basic rows of the Linux widget first (shell/SettingsEvent.js BASIC)', () => {
  const shell = fs.readFileSync(new URL('../shell/SettingsEvent.js', import.meta.url), 'utf8');
  assert.deepEqual(JSON.parse(shell.match(/var BASIC = (\[[^\]]*\])/)[1].replace(/'/g, '"')), BASIC);
  assert.equal(basic('keys.talk'), true);
  assert.equal(basic('popupSeconds'), false);
  assert.equal(basic(undefined), false);
});

test('the panel quit call quits the app like the tray menu, and only from the panel', () => {
  const main = fs.readFileSync(new URL('../app/main.js', import.meta.url), 'utf8');
  assert.match(main, /\n  quit: \(view\) => \(view === 'panel' \? \(app\.quit\(\), true\) : \{ error: 'Unknown call\.' \}\),\n/);
  assert.match(fs.readFileSync(new URL('../app/preload.cjs', import.meta.url), 'utf8'), /App calls: [^\n]*\bquit\b/);
  assert.match(fs.readFileSync(new URL('../app/ui/app.js', import.meta.url), 'utf8'), /iconButton\('power', t\('panel\.quit'\), \(\) => pilot\.call\('quit'\)\)/);
});
