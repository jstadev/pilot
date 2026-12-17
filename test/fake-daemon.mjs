#!/usr/bin/env node
// Test-only Pilot daemon for the overlay. Serves <PILOT_RUNTIME>/ctl.sock,
// answers commands, prints each command it receives and plays a scripted
// sequence of every event type to subscribers.
//
//   PILOT_RUNTIME=$XDG_RUNTIME_DIR/pilot-ui node test/fake-daemon.mjs \
//     [--step 1500] [--shots DIR] [--shell SHELLDIR] [--still IMG] [--no-script]
//
// --shots DIR    run grim at fixed points of the script (DIR/<name>.png)
// --shell DIR    open and close the panel through `quickshell -p DIR ipc`
// --still IMG    image for peek frames; default is an ffmpeg test pattern
// --scenes a,b   play only these scenes, in this order
//                (idle, listening, acting, cursor, finish, panel, peek,
//                 settings, popups, pillactive, lineheight; the last four are not in the default run)
// --no-script    only answer commands
// --voices       the settings event carries a voice catalog and the voice
//                commands (ensureModel, removeModel, sampleVoice), which
//                the fake answers with progress events and a new catalog

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defaults, update, event as settingsTable } from '../src/settings.js';

// `node --test test/` loads every file in test/. This is a tool, not a test.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const STEP = Number(opt('--step', '1500'));
const SHOTS = opt('--shots', null);
const SHELL = opt('--shell', null);
const NO_SCRIPT = args.includes('--no-script');
const VOICES = args.includes('--voices');
const SCENES = opt('--scenes', 'idle,listening,acting,cursor,finish,panel,peek').split(',');
const runtime = process.env.PILOT_RUNTIME || path.join(process.env.XDG_RUNTIME_DIR || '/tmp', 'pilot');
const sockPath = path.join(runtime, 'ctl.sock');

fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
try { fs.unlinkSync(sockPath); } catch {}

const state = {
  listening: false, mode: 'agent', voice: 'off', agent: 'idle', session: null,
  model: 'claude-opus-5-5', peek: false, own: 'up', stt: 'ok',
};
// Settings from src/settings.js: the same table, options and checks as the daemon.
let settings = defaults();
// The voice catalog of --voices, in the shape of speech.models.list() (the tts entries).
const catalog = [
  { id: 'piper-en-amy', kind: 'tts', lang: 'en', name: 'Amy', region: 'US', sex: 'female', quality: 'medium', sizeMb: 63, installed: true },
  { id: 'piper-en-alan', kind: 'tts', lang: 'en', name: 'Alan', region: 'GB', sex: 'male', quality: 'medium', sizeMb: 63, installed: false },
  { id: 'piper-el-rapunzelina', kind: 'tts', lang: 'el', name: 'Rapunzelina', region: 'GR', sex: 'female', quality: 'low', sizeMb: 28, installed: false },
];
const VOICE_COMMANDS = ['ensureModel', 'removeModel', 'sampleVoice'];
const settingsEvent = () => ({
  ...settingsTable(settings, VOICES ? catalog : null),
  ...(VOICES && { voices: catalog, commands: VOICE_COMMANDS }),
});
// Returns an error message, or null after the value was applied.
function applySetting(key, value) {
  const next = update(settings, key, value);
  if (next.error) return next.error;
  settings = next.values;
  if (key === 'mode') setState({ mode: value });
  emit(settingsEvent());
  return null;
}

const logs = [];
const clients = new Set();
let peekSeq = 0;
let peekTimer = null;
let still = opt('--still', null);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (c, ev) => c.write(JSON.stringify(ev) + '\n');
const emit = (ev) => { for (const c of clients) send(c, ev); };
const emitState = () => emit({ ev: 'state', ...state });
const log = (kind, text) => {
  const item = { ev: 'log', at: Date.now(), kind, text };
  logs.push(item);
  if (logs.length > 200) logs.shift();
  emit(item);
};
const setState = (patch) => { Object.assign(state, patch); emitState(); };

function shot(name) {
  if (!SHOTS) return;
  const file = path.join(SHOTS, `${name}.png`);
  try {
    execFileSync('grim', [file]);
    console.log(`shot ${file}`);
  } catch (e) {
    console.log(`shot failed ${name}: ${e.message}`);
  }
}

function shellIpc(fn) {
  if (!SHELL) return;
  try {
    const out = execFileSync('quickshell', ['-p', SHELL, 'ipc', 'call', 'pilot', fn], { encoding: 'utf8' });
    console.log(`ipc ${fn} ${out.trim()}`);
  } catch (e) {
    console.log(`ipc ${fn} failed: ${e.message}`);
  }
}

function ensureStill() {
  if (still) return still;
  const file = path.join(runtime, 'still.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720', '-frames:v', '1', file]);
  still = file;
  return file;
}

function peekFrame() {
  const file = path.join(runtime, `peek-${peekSeq % 2}.jpg`);
  fs.copyFileSync(ensureStill(), file);
  fs.chmodSync(file, 0o600);
  const t = peekSeq / 6;
  emit({
    ev: 'peek', path: file, seq: peekSeq, w: 1280, h: 720,
    cx: Math.round(640 + 360 * Math.cos(t)), cy: Math.round(360 + 200 * Math.sin(t)),
  });
  peekSeq += 1;
}

function setPeek(on) {
  setState({ peek: on });
  clearInterval(peekTimer);
  peekTimer = null;
  if (on) {
    peekFrame();
    peekTimer = setInterval(peekFrame, 250);
  }
}

const err = (c, message) => send(c, { ev: 'error', source: 'ipc', message });
const isToggle = (v) => v === true || v === false || v === 'toggle';
const MODES = ['agent', 'dictate'];

function onCommand(c, msg) {
  console.log(`cmd ${JSON.stringify(msg)}`);
  switch (msg.cmd) {
    case 'subscribe':
      clients.add(c);
      send(c, { ev: 'state', ...state });
      send(c, settingsEvent());
      for (const item of logs.slice(-30)) send(c, item);
      if (!NO_SCRIPT && !scriptStarted) { scriptStarted = true; script().catch((e) => console.log(`script ${e.stack}`)); }
      return;
    case 'status':
      return send(c, { ev: 'state', ...state });
    case 'listen': {
      if (!isToggle(msg.on)) return err(c, 'The listen command needs on: true, false or "toggle".');
      if (msg.mode !== undefined && !MODES.includes(msg.mode)) return err(c, 'Unknown mode.');
      const on = msg.on === 'toggle' ? !state.listening : msg.on;
      return setState({ listening: on, voice: on ? 'ready' : 'off', ...(msg.mode ? { mode: msg.mode } : {}) });
    }
    case 'mode':
      if (!MODES.includes(msg.mode)) return err(c, 'Unknown mode.');
      return setState({ mode: msg.mode });
    case 'send': {
      if (typeof msg.text !== 'string' || msg.text.length < 1 || msg.text.length > 8000)
        return err(c, 'The text must have 1 to 8000 characters.');
      log('you', msg.text);
      setState({ agent: 'thinking', session: state.session || 'fake-session' });
      setTimeout(() => {
        const text = `You typed: ${msg.text}`;
        emit({ ev: 'agent_text', text });
        log('claude', text);
        setState({ agent: 'idle' });
        emit({ ev: 'done', ok: true, summary: text.slice(0, 300), ms: 400 });
      }, 400);
      return;
    }
    case 'stop':
      return setState({ listening: false, voice: 'off', agent: 'idle' });
    case 'new':
      return setState({ session: null });
    case 'settings':
      return send(c, settingsEvent());
    case 'set': {
      const message = typeof msg.key === 'string' ? applySetting(msg.key, msg.value) : 'The set command needs a key.';
      if (message) send(c, { ev: 'error', source: 'settings', message });
      return;
    }
    case 'ensureModel':
    case 'removeModel':
    case 'sampleVoice': {
      const v = VOICES ? catalog.find((x) => x.id === msg.id) : null;
      if (!v) return err(c, VOICES ? 'Unknown voice.' : 'Unknown command.');
      if (msg.cmd === 'sampleVoice') return setTimeout(() => emit(settingsEvent()), 600);
      if (msg.cmd === 'removeModel') { v.installed = false; return emit(settingsEvent()); }
      // A download in 5 steps of 300 ms, then the new catalog.
      let received = 0;
      const total = v.sizeMb * 1e6;
      const tick = setInterval(() => {
        received = Math.min(total, received + total / 5);
        const done = received >= total;
        emit({ ev: 'models', id: v.id, received, total, status: done ? 'done' : 'downloading' });
        if (!done) return;
        clearInterval(tick);
        v.installed = true;
        emit(settingsEvent());
      }, 300);
      return;
    }
    case 'peek':
      if (!isToggle(msg.on)) return err(c, 'The peek command needs on: true, false or "toggle".');
      return setPeek(msg.on === 'toggle' ? !state.peek : msg.on);
    default:
      return err(c, 'Unknown command.');
  }
}

let scriptStarted = false;

const reply = 'The newest Hyprland release is open on my desktop. It adds a Lua config and faster layer rendering.';

const scenes = {
  async idle() {
    await sleep(STEP);
    shot('1-idle');
  },

  async listening() {
    setState({ listening: true, voice: 'ready' });
    let speaking = true;
    const levels = (async () => {
      for (let i = 0; speaking; i++) {
        emit({ ev: 'level', rms: state.voice === 'speech' ? 0.18 + 0.22 * Math.abs(Math.sin(i / 2.3)) : 0.02 });
        await sleep(100);
      }
    })();
    await sleep(600);
    setState({ voice: 'speech' });
    const words = 'Open the browser and find the latest Hyprland release notes'.split(' ');
    for (let i = 1; i <= words.length; i++) {
      emit({ ev: 'partial', text: words.slice(0, i).join(' ') });
      await sleep(220);
      if (i === 7) shot('2-listening-partial');
    }
    setState({ voice: 'transcribing' });
    speaking = false;
    await levels;
    await sleep(500);
    const final = words.join(' ');
    emit({ ev: 'final', text: final, engine: 'scribe_v3', mode: 'agent' });
    log('you', final);
    setState({ voice: 'ready', agent: 'thinking', session: 'fake-session' });
    await sleep(STEP);
  },

  async acting() {
    setState({ agent: 'acting' });
    const act = (tool, label, x, y) => {
      emit({ ev: 'action', tool, desktop: 'own', label, x, y });
      log('action', label);
    };
    act('launch', 'Open google-chrome on Claude\'s desktop');
    await sleep(700);
    act('click', 'Click the address bar at 640,62', 640, 62);
    await sleep(700);
    act('type', 'Type "hyprland release notes"');
    await sleep(700);
    emit({ ev: 'agent_text', text: reply });
    log('claude', reply);
    await sleep(STEP);
    shot('3-pill-claude');
  },

  async cursor() {
    emit({ ev: 'action', tool: 'click', desktop: 'user', label: 'Click Save at 1200,600', x: 1200, y: 600 });
    log('action', 'Click Save at 1200,600');
    emit({ ev: 'cursor', desktop: 'user', x: 700, y: 420, phase: 'move' });
    await sleep(600);
    emit({ ev: 'cursor', desktop: 'user', x: 1200, y: 600, phase: 'move' });
    await sleep(110);
    shot('4-cursor-glide');
    await sleep(300);
    emit({ ev: 'cursor', desktop: 'user', x: 1200, y: 600, phase: 'click' });
    await sleep(120);
    shot('5-cursor-click');
    await sleep(800);
    emit({ ev: 'cursor', desktop: 'user', x: 1200, y: 600, phase: 'type' });
    await sleep(300);
    shot('6-cursor-type');
    await sleep(STEP);
    emit({ ev: 'cursor', desktop: 'user', x: 1200, y: 600, phase: 'hide' });
  },

  async finish() {
    const message = 'The speech service did not answer. Try again.';
    emit({ ev: 'error', source: 'stt', message });
    log('error', message);
    setState({ agent: 'idle', listening: false, voice: 'off' });
    emit({ ev: 'done', ok: true, summary: reply, ms: 5400, cost: 0.04 });
    await sleep(STEP);
  },

  async panel() {
    shellIpc('open');
    await sleep(600);
    shot('7-panel');
  },

  async peek() {
    setPeek(true);
    await sleep(1200);
    shot('8-peek-with-panel');
    shellIpc('close');
    await sleep(800);
    shot('9-peek');
    await sleep(STEP);
    setPeek(false);
  },
};

// Qt key codes and modifier flags for the recorder hooks.
const QT = { space: 0x20, d: 0x44, t: 0x54, shift: 0x02000000, ctrl: 0x04000000, alt: 0x08000000, meta: 0x10000000 };

function shellCall(...callArgs) {
  if (!SHELL) return '';
  try {
    const out = execFileSync('quickshell', ['-p', SHELL, 'ipc', 'call', 'pilot', ...callArgs.map(String)], { encoding: 'utf8' });
    console.log(`ipc ${callArgs.join(' ')} -> ${out.trim()}`);
    return out.trim();
  } catch (e) {
    console.log(`ipc ${callArgs.join(' ')} failed: ${e.message}`);
    return '';
  }
}

Object.assign(scenes, {
  async settings() {
    shellIpc('settings');
    await sleep(700);
    shot('10-settings');
    shellCall('record', 'talk');
    await sleep(300);
    shot('11-recorder');
    shellCall('recordKey', 'talk', QT.t, 0);
    await sleep(300);
    shot('12-recorder-no-mod');
    shellCall('recordKey', 'talk', QT.t, QT.meta | QT.alt);
    await sleep(500);
    shot('13-recorded');
    // The same combo as Talk on Dictate: the daemon answers with an error.
    shellCall('record', 'dictate');
    shellCall('recordKey', 'dictate', QT.t, QT.meta | QT.alt);
    await sleep(500);
    shot('14-settings-error');
    console.log(`status ${shellCall('status')}`);
    shellIpc('close');
    await sleep(STEP);
  },

  async popups() {
    setState({ agent: 'acting' });
    emit({ ev: 'action', tool: 'click', desktop: 'own', label: 'Click the address bar at 640,62', x: 640, y: 62 });
    await sleep(400);
    emit({ ev: 'action', tool: 'type', desktop: 'own', label: 'Type "hyprland release notes"' });
    await sleep(400);
    shot('15-popup-action');
    emit({ ev: 'agent_text', text: 'I am looking at the page now.' });
    setState({ agent: 'idle' });
    emit({ ev: 'done', ok: true, summary: reply, ms: 5400, firstMs: 900 });
    await sleep(400);
    shot('16-popup-answer');
    emit({ ev: 'error', source: 'stt', message: 'The speech service did not answer. Try again.' });
    await sleep(400);
    shot('17-popup-error');
    await sleep(6500);
    shot('18-popups-gone');
  },

  // Line height 2.0 on the answer popup and the feed; a short answer is cut to its first sentence.
  async lineheight() {
    applySetting('lineHeight', 2);
    emit({ ev: 'done', ok: true, summary: 'The flight to Berlin leaves at 07:40 from gate B12 and costs 189 euros. Two other flights are later.', ms: 2100, firstMs: 700 });
    await sleep(500);
    shot('21-popup-lineheight-2');
    applySetting('answerLength', 'detailed');
    emit({ ev: 'done', ok: true, summary: 'Your calendar has three meetings tomorrow: the team call at 09:00, lunch with Maria at 13:00 and the review at 16:30. The review room changed to 4B, so the invite now shows the new room and the link for the remote people.', ms: 2100, firstMs: 700 });
    await sleep(500);
    shot('22-popup-detailed-lineheight-2');
    shellIpc('open');
    await sleep(700);
    shot('23-feed-lineheight-2');
    shellIpc('close');
    await sleep(STEP);
  },

  async pillactive() {
    setState({ listening: false, voice: 'off', agent: 'idle' });
    applySetting('pill', 'active');
    await sleep(4800);
    shot('19-pill-hidden');
    emit({ ev: 'action', tool: 'click', desktop: 'own', label: 'Click Save at 812,440', x: 812, y: 440 });
    await sleep(600);
    shot('20-pill-shown-on-event');
    applySetting('pill', 'always');
  },
});

async function script() {
  for (const name of SCENES) {
    if (!scenes[name]) { console.log(`unknown scene ${name}`); continue; }
    console.log(`scene ${name}`);
    await scenes[name]();
  }
  console.log('script done');
}

const server = net.createServer((c) => {
  c.setEncoding('utf8');
  let buf = '';
  c.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { err(c, 'The command is not valid JSON.'); continue; }
      if (!msg || typeof msg.cmd !== 'string') { err(c, 'The command needs a cmd field.'); continue; }
      onCommand(c, msg);
    }
  });
  c.on('close', () => clients.delete(c));
  c.on('error', () => clients.delete(c));
});

server.listen(sockPath, () => {
  fs.chmodSync(sockPath, 0o600);
  console.log(`listening ${sockPath} pid ${process.pid}`);
});

const quit = () => {
  clearInterval(peekTimer);
  server.close();
  try { fs.unlinkSync(sockPath); } catch {}
  process.exit(0);
};
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
