// Pilot daemon: wires voice, agent, desk, speech and the control socket, owns the state and the log feed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { Ipc, runtimeDir } from './ipc.js';
import { Voice, sameRequest } from './voice.js';
import { pressKeys } from './type.js';
import { createDictation } from './dictation.js';
import * as settingsStore from './settings.js';
import { createCloud } from './cloud-client.js';
import { createInstant } from './instant.js';
import { isStop as stopWord } from './lang/index.js';
import { Memory } from './memory.js';
import { redact } from './redact.js';
import { addressed, insertAnswer, turnEnd, smallTalk, TURN } from './addressed.js';
import { doctor, explain } from './doctor.js';
import { captureCommand, listMics, remember as rememberMics } from './audio.js';
import { CATALOG, isCompat } from './providers/catalog.js';
import { baseUrlOf, hasKeys, listModels } from './providers/keys.js';

const LOG_MAX = 200, LOG_SENT = 30, LOG_TEXT = 2000;
// the provider process closes after this long with no turn and no listening. The session id
// stays, so the next turn resumes the conversation. PILOT_IDLE_CLOSE_MS is for tests only.
const IDLE_CLOSE_MS = 5 * 60000;
// The history retention runs at start (new Memory) and then once a day.
const PRUNE_MS = 864e5;
// The notes of the focused app go with a request; the focus query waits at most this long (hyprctl takes 5 to 20 ms).
const FOCUS_WAIT_MS = 150;
// A spoken part that is only a stop word of any language pack (src/lang) interrupts the agent instead of going to it.
export const isStop = (text) => stopWord(text);

// The language of a spoken answer: Greek when it has Greek letters.
export const replyLang = (text) => /[\u0370-\u03ff\u1f00-\u1fff]/u.test(text) ? 'el' : 'en';

// The parts of the daemon come from their own modules. A part that does not load leaves the daemon running and
// says which part is missing.
const PARTS = {
  provider: ['./providers/index.js', 'the agent cannot run'],
  speech: ['./speech/index.js', 'voice replies are off'],
  platform: ['./platform/index.js', 'dictation and the desktop tools are off'],
};
async function loadPart(name) {
  const [file, effect] = PARTS[name];
  try { return { mod: await import(file) }; } catch (e) {
    const why = String(e?.message || e).split('\n')[0].slice(0, 160);
    return { mod: null, warning: `The ${name} part (src/${file.slice(2)}) did not load, so ${effect}: ${why}` };
  }
}

// The agent while the provider part is missing: each message gets the reason as an error.
class MissingAgent extends EventEmitter {
  constructor(message, model) { super(); this.message = message; this.model = model; }
  get state() { return { agent: 'idle', session: null, model: this.model }; }
  send() { throw new Error(this.message); }
  replace() { throw new Error(this.message); }
  configure({ model }) { this.model = model; this.emit('state', this.state); }
  warm() {}
  interrupt() {}
  reset() {}
  close() {}
}

// The desk while the platform part is missing: no desktop, and dictation says why.
class MissingDesk extends EventEmitter {
  constructor(message) { super(); this.message = message; }
  get ownUp() { return false; }
  start() {}
  typeText() { throw new Error(this.message); }
  hypr() { return Promise.reject(new Error(this.message)); }
  setPeek() {}
  close() {}
}

export { runtimeDir };

// config: audioCmd (a file key outside the settings table). settings: the values of settings.load(), saved to
// settingsFile on each `set`; keys go to bindsFile (null: no Hyprland binds, the app binds the keys itself).
// warnings: notes from loading the settings, shown in the feed.
// audio: 'capture' (the mic through audioCmd) or null (push mode: the app calls daemon.feed(int16Array)).
// provider, speech, platform: the modules ({ createAgent, login, loginStatus }, { createSpeech,
// play }, { platform }); undefined loads them from src/, null runs without that part. The platform result is the desk of
// the agent tools and types the dictation; it gets stateDir for the browser profiles. modelsDir: the speech models.
// ports: the CDP ports of the browser tools ({ user, own }; default 9341 and 9342).
// deps for tests: Desk (a class in place of the platform result), Voice.
export async function createDaemon({ runtime = runtimeDir(), config = {}, stateDir = path.join(os.homedir(), '.local/state/pilot'),
  settings = settingsStore.defaults(), settingsFile = settingsStore.FILE, bindsFile = settingsStore.BINDS, warnings = [],
  audio = 'capture', provider, speech, platform, modelsDir = path.join(stateDir, 'models'), ports,
  Desk, Voice: VoiceClass = Voice, turn, ...unknown } = {}) {
  // A caller with an old option (Agent, typeText) would get the real parts in its place, e.g. a real agent process.
  const stale = Object.keys(unknown);
  if (stale.length) throw new Error(`createDaemon has no option ${stale.join(', ')}.`);
  let values = settings;
  warnings = [...warnings];
  const part = async (name, given) => {
    if (given !== undefined) return given;
    const { mod, warning } = await loadPart(name);
    if (warning) warnings.push(warning);
    return mod;
  };
  const [providers, speechMod, platformMod] = await Promise.all([part('provider', provider), part('speech', speech), part('platform', platform)]);
  let speechApi = null;
  if (speechMod) {
    try { speechApi = await speechMod.createSpeech({ dir: modelsDir, onProgress: (p) => modelProgress(p) }); } catch (e) { warnings.push(`Speech did not start, so voice replies are off: ${e?.message || e}`); }
  }
  const desk = Desk ? new Desk({ runtime, stateDir, ports }) : platformMod ? platformMod.platform({ runtime, stateDir, ports })
    : new MissingDesk('The platform part (src/platform/index.js) is missing, so Pilot cannot type or use the desktop.');
  desk.mainScreen = values.mainScreen ?? 'auto';
  // The voices that speech knows, for the settings check and the choices; null without speech.
  const voices = () => {
    try { const list = speechApi?.tts.voices(); return Array.isArray(list) ? list : null; } catch { return null; }
  };
  // Pilot Cloud for speechEngine "cloud" with an address and a device token (SPEC.md). null while the speech engine is
  // local, and while the address or the token is missing (the voice then says what to add).
  let cloud = null;
  const cloudFor = () => values.speechEngine === 'cloud' && values.cloudUrl && values.cloudToken ? createCloud({ url: values.cloudUrl, token: values.cloudToken }) : null;
  // Voice calls stt(pcm, { lang }); the client takes the language as its second argument. Each adapter keeps its own
  // client, so a part in flight ends with the client it started with.
  const voiceCloud = (c = cloud) => c ? { stt: (pcm, { lang }) => c.stt(pcm, lang) } : undefined;
  const speechOptions = () => ({ engine: values.speechEngine, model: values.sttModel, cloud: voiceCloud() });
  try { cloud = cloudFor(); } catch (e) { warnings.push(e.message); }
  const voice = new VoiceClass({ lang: values.lang, audioCmd: captureCommand(values.micDevice, config.audioCmd || null), speech: speechApi,
    source: audio === null ? 'push' : 'capture', ...speechOptions() });
  const agentConfig = () => ({ ...config, model: values.model, effort: values.effort, answerLength: values.answerLength,
    shellAccess: values.shellAccess, baseUrl: values.baseUrl });
  const noAgent = providers ? null : 'The agent part is missing (src/providers/index.js), so Pilot cannot send this to an agent.';
  // One memory for every agent of this daemon: a new provider keeps the routes, lessons and notes.
  const memory = new Memory({ dir: stateDir, historyDays: values.historyDays, enabled: values.memory });
  // The pilot_settings tool of the agent (src/tools.js): the settings now, and a change through the same code as `set`.
  const agentSettings = {
    read: () => ({ values, schema: settingsStore.schema(), options: settingsStore.options(values, voices()) }),
    set: (key, value) => set(key, value, null),
  };
  const makeAgent = () => noAgent ? new MissingAgent(noAgent, values.model)
    : providers.createAgent({ provider: values.provider, desk, config: agentConfig(), stateDir, memory, settings: agentSettings });
  let agent = makeAgent();
  const ipc = new Ipc({ runtime });
  const logDir = path.join(stateDir, 'log');
  const log = [];
  const dictation = createDictation();
  let mode = values.mode, peek = false, sttState = 'unknown', typedBefore = false, typing = Promise.resolve(), writing = Promise.resolve();

  const state = () => {
    const a = agent.state;
    return { ev: 'state', listening: listening(), mode, voice: voice.state, agent: a.agent, session: a.session, model: a.model,
      peek, own: desk.ownUp ? 'up' : 'down', stt: sttState };
  };
  let last = '', idleTimer = null;
  const idleMs = Number(process.env.PILOT_IDLE_CLOSE_MS) || IDLE_CLOSE_MS;
  // Each change broadcasts one state event; an unchanged state sends nothing.
  const changed = () => {
    const s = state(), key = JSON.stringify(s);
    if (s.listening || s.agent !== 'idle') { clearTimeout(idleTimer); idleTimer = null; }
    else idleTimer ??= setTimeout(() => { idleTimer = null; Promise.resolve().then(() => agent.close()).catch(() => {}); }, idleMs).unref();
    if (key !== last) { last = key; ipc.broadcast(s); }
  };

  const day = () => new Date().toLocaleDateString('sv');
  // `extra`: fields for the day log and the feed item, e.g. { via: 'batch' } on a spoken part.
  function note(kind, text, extra = {}) {
    // Feed, popups and the day log never show a key, a password or a card number (src/redact.js).
    const item = { ev: 'log', at: Date.now(), kind, text: redact(String(text)).slice(0, LOG_TEXT), ...extra };
    log.push(item);
    if (log.length > LOG_MAX) log.shift();
    ipc.broadcast(item);
    record({ at: item.at, kind, text: item.text, ...extra });
  }
  // One line in the day log only (timing records are not feed items).
  function record(obj) {
    if (values.historyDays === 0) return;
    const line = JSON.stringify(obj) + '\n', file = path.join(logDir, day() + '.jsonl');
    writing = writing.then(async () => {
      await fs.promises.mkdir(logDir, { recursive: true, mode: 0o700 });
      await fs.promises.appendFile(file, line, { mode: 0o600 });
    }).catch(() => console.error('pilot: could not append the day log'));
  }
  const fail = (source, message) => {
    const text = redact(String(message || 'Something failed.'));
    ipc.broadcast({ ev: 'error', source, message: text });
    note('error', text);
  };

  // The `stt` field of the state: with the cloud engine, whether Pilot Cloud answers and has its speech key. Local speech
  // stays "unknown" until its first final.
  const checkStt = () => {
    const c = values.speechEngine === 'cloud' ? cloud : null;
    if (!c) { sttState = values.speechEngine === 'cloud' ? 'down' : sttState === 'down' ? 'unknown' : sttState; return changed(); }
    c.health().then((h) => { sttState = h.ready ? 'ok' : 'down'; }, () => { sttState = 'down'; }).then(changed);
  };

  // ---- Voice reply: one spoken answer at a time; a new spoken part, Stop or a new turn ends it at once ----
  let reply = null;
  const hush = () => { reply?.abort(); reply = null; };
  async function speak(text) {
    hush();
    if (!values.voiceReply || !speechMod || !(cloud || speechApi) || !text) return;
    const ctl = reply = new AbortController(), lang = replyLang(text);
    try {
      // The voice settings name a local voice per language; Pilot Cloud picks its own voice for the language.
      const { pcm, rate } = cloud ? await cloud.tts(text, { lang, signal: ctl.signal })
        : await speechApi.tts.speak(text, { lang, voice: { en: values.voice, el: values.voiceEl }, rate: values.voiceRate, volume: values.voiceVolume });
      if (!ctl.signal.aborted) await speechMod.play(pcm, rate, { signal: ctl.signal });
    } catch (e) {
      if (!ctl.signal.aborted) fail('speech', `The answer was not spoken: ${e?.message || 'speech failed.'}`);
    } finally { if (reply === ctl) reply = null; }
  }

  // A common command (scroll, keys, type, open an app or a site) runs at once with no model call (src/instant.js);
  // everything else goes to the agent. The check answers at once, so a stop word said next still comes after this.
  // extra.lang: the language the engine heard in the part (for the instant commands); not part of the feed item.
  // Returns true when an instant command ran it, a promise of that while the first app list loads, else false.
  function toAgent(text, { lang, ...extra } = {}) {
    hush();
    note('you', text, extra);
    const done = values.instantCommands && instant.handle(text, lang);
    if (done === true) return true;
    Promise.resolve(done).then((ok) => ok || focused(() => agent.send(text))).catch((e) => fail('agent', explain(e?.message)));
    return done || false;
  }

  // ---- One utterance, one request ----
  // A spoken part does not go to the agent at once. It waits until the speaker is done: TURN.completeMs of silence after a
  // part that reads as complete, TURN.openMs after one that needs more (turnEnd in src/addressed.js), and as long as the
  // speaker talks or a part decodes. Parts that wait together go as one request. A part that comes while the agent runs the
  // request of the part before it (its speech begins within TURN.joinMs of the end of that part) is the same request: the
  // running turn stops (agent.replace) and the joined text goes in the same session. Thanks and okay start no turn while work runs. An instant command runs at once.
  // A part without a time (a caller with no speech timing) goes at once and joins nothing.
  const wait = { ...TURN, ...turn };
  let held = null;     // the request that waits: { base, prefix, tail, at, since, provisional, lang, timer }
  let sentTurn = null; // the request that went to the agent last: { text, base, head, heard, finished, provisional }
  const running = () => !!sentTurn && !sentTurn.finished;
  const dropTurn = () => { clearTimeout(held?.timer); held = null; sentTurn = null; };
  const joined = (...parts) => parts.filter(Boolean).join(' ');
  function arm() {
    clearTimeout(held.timer);
    if (held.at == null) return release();
    const ms = turnEnd(joined(held.prefix, held.tail)) === 'complete' ? wait.completeMs : wait.openMs;
    held.timer = setTimeout(release, Math.max(0, held.at + ms - Date.now())).unref();
  }
  function release() {
    const h = held;
    if (!h) return;
    clearTimeout(h.timer);
    // The speaker talks again, or a later part decodes: its text joins this request (the next arm() checks again).
    if (h.at != null && Date.now() - h.since < wait.maxMs && (voice.state === 'speech' || (!h.provisional && voice.state === 'transcribing'))) {
      // A state that never changes must not hold the request for ever: check again when the longest wait is over.
      h.timer = setTimeout(release, Math.max(0, h.since + wait.maxMs - Date.now())).unref();
      return;
    }
    held = null;
    // The text of the running request now: its final may have changed it after this part began to wait.
    const again = !!h.base && running(), base = again ? sentTurn.text : '', mine = joined(h.prefix, h.tail), text = joined(base, mine);
    sentTurn = { text, base, head: h.prefix, heard: h.at ?? Date.now(), finished: false, provisional: h.provisional };
    Promise.resolve().then(() => again ? agent.replace(text) : focused(() => agent.send(text))).catch((e) => fail('agent', explain(e?.message)));
  }
  function queue(text, { at, from, lang, provisional }) {
    if (held) {
      // The final of a part replaces its early text; a new part follows the parts that wait.
      if (!held.provisional) held.prefix = joined(held.prefix, held.tail);
      Object.assign(held, { tail: text, provisional, at: at ?? held.at, lang: lang ?? held.lang });
    } else {
      const base = at != null && running() && from - sentTurn.heard < wait.joinMs ? sentTurn.text : '';
      held = { base, prefix: '', tail: text, at, since: Date.now(), provisional, lang };
    }
    arm();
  }
  // Same return as toAgent: true when an instant command ran it, a promise of that while the first app list loads, else false.
  function hear(text, { at = null, from = at, lang, provisional = false } = {}) {
    if (!provisional && at != null && smallTalk(text) && (held || running() || agent.state.agent !== 'idle')) return false;
    const done = !held && values.instantCommands && instant.handle(text, lang);
    if (done === true) return true;
    const go = () => queue(text, { at, from, lang, provisional });
    if (!done) { go(); return false; }
    done.then((ok) => { if (!ok) go(); }).catch((e) => fail('agent', explain(e?.message)));
    return done;
  }

  // ---- Voice ----
  // A new mode or speech engine while listening: the open part ends with its old tag and engine (its final still comes),
  // then the mic starts again. Voice clears its session when the capture has closed, so the start waits for that.
  let relisten = false;
  const listening = () => voice.listening || relisten;
  function resume() {
    if (!relisten || voice.listening) return;
    relisten = false;
    voice.start({ mode });
  }
  function restart() {
    relisten = true;
    voice.stop();
    resume();
  }
  voice.on('state', () => { resume(); changed(); if (held) arm(); });
  voice.on('level', (rms) => { if (voice.listening) ipc.broadcast({ ev: 'level', rms }); });
  voice.on('partial', (text) => { if (text) hush(); ipc.broadcast({ ev: 'partial', text }); });
  voice.on('error', (message, source) => fail(source === 'audio' ? 'audio' : 'stt', message));
  // Agent mode early start: a complete request goes to the agent before the pause ends its part. Its final then goes
  // only when the request changed, and replaces the early turn (one interrupt, the whole request resent). An early
  // request that an instant command ran started no turn: its changed final takes the usual path, so it does not stop
  // another turn that runs.
  const early = new Set(), earlyInstant = new Set(); // the early texts that wait for their final; those that an instant command ran
  let stops = 0; // counts stops: a request waiting for the focus (app notes) checks it
  voice.on('early', ({ text, tag, at, from }) => {
    if ((tag?.mode ?? mode) !== 'agent' || isStop(text) || insertAnswer(text) || !forPilot(text)) return;
    // Thanks, okay or a noise word while work runs is no request: its final decides (it may carry more words).
    if (smallTalk(text) && (held || running() || agent.state.agent !== 'idle')) return;
    early.add(text);
    earlyInstant.delete(text);
    const ran = hear(text, { at, from, provisional: true });
    if (ran === true) earlyInstant.add(text);
    else if (ran) ran.then((ok) => { if (ok === true && early.has(text)) earlyInstant.add(text); }, () => {});
  });
  // Each part goes by the mode it was spoken in (its tag), not by the mode of now.
  // The language of a part: the one the engine heard, else the setting; "auto" with nothing heard is Greek and English.
  const partLang = (heard) => heard ?? (values.lang === 'auto' ? 'mix' : values.lang);
  voice.on('final', ({ text, engine, tag, lang: heard, early: sent, at, from }) => {
    hush();
    if (sttState !== 'ok') { sttState = 'ok'; changed(); }
    const partMode = tag?.mode ?? mode;
    const wasEarly = !!sent && early.has(sent), ranInstant = wasEarly && earlyInstant.has(sent);
    if (wasEarly) { early.delete(sent); earlyInstant.delete(sent); }
    ipc.broadcast({ ev: 'final', text, engine, mode: partMode });
    if (insertAnswer(text)) insertLast(text);
    else if (partMode === 'dictate') {
      // Parts type in order, one at a time, through src/dictation.js: the dictationStyle setting, the style of the
      // focused app, and the edit commands on what was typed since the mic started.
      typing = typing.then(() => {
        if (!typedBefore) dictation.reset();
        typedBefore = true;
        return dictation.run(text, { style: values.dictationStyle, lang: partLang(heard), write: (t) => desk.typeText(t),
          press: desk.pressKeys ? (keys) => desk.pressKeys(keys) : desk.os === 'linux' ? (keys) => pressKeys(keys) : null,
          focus: desk.focusedApp ? () => desk.focusedApp() : null,
          complete: typeof providers?.complete === 'function' ? (req) => providers.complete(values.provider,
            isCompat(values.provider) ? { ...req, model: values.model, baseUrl: values.baseUrl } : req) : null });
      }).then(({ typed, deleted }) => {
        if (typed) { ipc.broadcast({ ev: 'typed', text: typed }); note('typed', typed.trim()); }
        if (deleted) note('typed', `Deleted: ${deleted.trim()}`);
      }, (e) => fail('desk', e?.message));
    } else if (wasEarly && !(held?.provisional && held.tail === sent) && (!ranInstant || sameRequest(sent, text))) {
      // The early request already went out: an unchanged final sends nothing, a changed one replaces it.
      note('you', text, { via: 'batch' });
      if (sameRequest(sent, text)) return;
      const whole = joined(sentTurn?.base, sentTurn?.head, text);
      if (sentTurn) Object.assign(sentTurn, { text: whole, provisional: false });
      Promise.resolve().then(() => agent.replace(whole)).catch((e) => fail('agent', e?.message));
    } else if (isStop(text)) {
      note('you', text);
      dropTurn();
      (stops++, Promise.resolve()).then(() => agent.interrupt()).catch((e) => fail('agent', e?.message));
    } else if (!forPilot(text)) note('action', `Not for Pilot: ${text}`);
    else {
      note('you', text, { via: 'batch' });
      hear(text, { at, from, lang: heard, provisional: false });
    }
  });

  // ---- Speech for Pilot, the last answer, mics and pilot doctor (src/addressed.js, src/audio.js, src/doctor.js) ----
  const forPilot = (text) => !values.addressCheck || addressed(text).for;
  // "insert that", "γράψε την απάντηση": the last answer of the agent goes into the focused window, after the parts
  // that type before it, through the dictation write.
  let lastText = '', answer = '';
  function insertLast(said) {
    note('you', said);
    if (!answer) return fail('desk', 'There is no answer to type yet. Ask the agent first, then say "insert that".');
    const t = answer;
    typing = typing.then(() => desk.typeText(t)).then(() => { ipc.broadcast({ ev: 'typed', text: t }); note('typed', t); }, (e) => fail('desk', e?.message));
  }
  // The microphones for the micDevice choices. The daemon's own capture (Linux) asks the system (pactl). With push audio
  // (the app, every OS) only the app's own list counts: a pactl id is not a Chromium deviceId.
  const refreshMics = () => (audio === null ? Promise.resolve(null) : listMics().catch(() => null));
  function mics(list) {
    rememberMics(list);
    ipc.broadcast(settingsEvent());
  }
  // One doctor run at a time: a second request gets the same result.
  let checking = null;
  function runDoctor(client) {
    checking ??= doctor({ values, desk, speech: speechApi, providers, stateDir }).finally(() => { checking = null; });
    checking.then((checks) => ipc.reply(client, { ev: 'doctor', checks }), (e) => ipc.reply(client, { ev: 'error', source: 'ipc', message: `The checks did not run: ${e?.message || 'unknown error.'}` }));
  }

  // ---- Agent and desk ----
  const cursor = (c) => ipc.broadcast({ ev: 'cursor', desktop: c.desktop, x: c.x, y: c.y, phase: c.phase });
  const action = (x) => {
    const label = redact(String(x.label ?? ''));
    ipc.broadcast({ ev: 'action', tool: x.tool, desktop: x.desktop, label, ...(x.x != null ? { x: x.x, y: x.y } : {}) });
    note('action', label);
  };
  const instant = createInstant({ desk, onAction: action, onError: (message) => fail('desk', message), lang: () => partLang(null) });
  function attach(a) {
    a.on('state', changed);
    a.on('text', (raw) => { lastText = String(raw); const text = redact(lastText); ipc.broadcast({ ev: 'agent_text', text }); note('claude', text); });
    // Text before a tool call is narration: the day log only, never the feed, a popup or the answer.
    a.on('narration', (raw) => record({ at: Date.now(), kind: 'narration', text: redact(String(raw)).slice(0, LOG_TEXT) }));
    a.on('action', action);
    a.on('cursor', cursor);
    a.on('done', (d) => {
      const firstMs = Number.isFinite(d.firstMs) ? d.firstMs : null, summary = redact(String(d.summary ?? '')).slice(0, 300);
      ipc.broadcast({ ev: 'done', ok: d.ok, summary, ms: d.ms, firstMs, ...(d.cost != null ? { cost: d.cost } : {}) });
      record({ at: Date.now(), kind: 'done', ok: d.ok, ms: d.ms, firstMs });
      if (sentTurn) sentTurn.finished = true;
      if (d.ok) { answer = lastText || summary; speak(summary); }
      lastText = '';
    });
    a.on('error', (message) => fail('agent', explain(message)));
  }
  attach(agent);
  // A warm start counts as use: the idle close counts again from now (changed() starts the new count).
  const awake = () => { clearTimeout(idleTimer); idleTimer = null; };
  // Start the provider before a typed or spoken message, without resetting the conversation.
  const warm = () => { awake(); return Promise.resolve().then(() => agent.warm?.()).catch((e) => fail('agent', e?.message)); };
  // A new provider: the old agent ends (its running turn too). The new one gets its binary now, but no process yet.
  async function swapAgent() {
    const old = agent, next = makeAgent();
    dropTurn();
    old.removeAllListeners();
    agent = next;
    attach(agent);
    changed();
    Promise.resolve().then(() => agent.prepare?.()).catch((e) => fail('agent', e?.message));
    try { await old.close(); } catch { /* closing anyway */ }
  }
  desk.on('peek', (p) => ipc.broadcast({ ev: 'peek', path: p.path, seq: p.seq, w: p.w, h: p.h, cx: p.cx ?? null, cy: p.cy ?? null }));
  desk.on('own', changed);
  desk.on('peekoff', () => { peek = false; changed(); });
  desk.on('cursor', cursor);
  desk.on('error', (message) => fail('desk', message));

  // ---- Settings ----
  // client null: the agent changes a setting; the refusal goes back to the tool as the return value of set().
  const refuse = (client, message) => { if (client) ipc.reply(client, { ev: 'error', source: 'settings', message }); return message; };
  // A failure after the save goes to the feed, and to the client that asked when it does not get the feed.
  const applyFailed = (client, message) => {
    if (!ipc.subscribed.has(client)) refuse(client, message);
    fail('settings', message);
  };
  function apply(key, client) {
    if (key === 'lang') voice.setLang(values.lang);
    else if (key === 'mainScreen') desk.mainScreen = values.mainScreen;
    // A new server address is a new agent: the history of one server never goes to another.
    else if (key === 'provider' || key === 'shellAccess' || key === 'baseUrl') swapAgent().catch((e) => applyFailed(client, e?.message));
    else if (key === 'model' || key === 'effort' || key === 'answerLength') {
      if (typeof agent.configure === 'function') agent.configure({ model: values.model, effort: values.effort, answerLength: values.answerLength });
    } else if (key === 'speechEngine' || key === 'sttModel' || key === 'cloudUrl' || key === 'cloudToken') {
      // The voice options are read at each start of the mic, so a running session restarts with them.
      try { cloud = cloudFor(); } catch (e) { cloud = null; applyFailed(client, e.message); }
      Object.assign(voice, speechOptions());
      checkStt();
      if (voice.listening) restart();
    } else if (key === 'voiceReply') { if (!values.voiceReply) hush(); }
    else if (key === 'historyDays' || key === 'memory') memory.configure({ historyDays: values.historyDays, enabled: values.memory });
    else if (key === 'micDevice') {
      if (config.audioCmd) applyFailed(client, 'The config file sets audioCmd, so the microphone choice applies only without it.');
      else { voice.cmd = captureCommand(values.micDevice); if (voice.listening) restart(); }
    }
    else if (key === 'mode') { mode = values.mode; typedBefore = false; voice.retag({ mode }); }
    else if (key.startsWith('keys.') && bindsFile !== null) {
      const done = settingsStore.writeBinds(values.keys, { file: bindsFile });
      if (done === null) applyFailed(client, `${bindsFile} is missing, so the new key is saved but not bound.`);
      // The rename gives the file a new inode, which Hyprland's file watch does not see: reload by hand.
      else if (done) Promise.resolve().then(() => desk.hypr('reload')).catch(() => applyFailed(client, 'Hyprland did not reload the new key. Run hyprctl reload.'));
    }
  }
  function set(key, value, client) {
    const next = settingsStore.update(values, key, value, voices()?.map((v) => v.id) ?? null);
    if (next.error) return refuse(client, next.error);
    try { settingsStore.save(next.values, settingsFile); } catch (e) { return refuse(client, 'The settings were not saved. ' + e.message); }
    values = next.values;
    try { apply(key, client); } catch (e) { applyFailed(client, e?.message || 'The new setting did not apply.'); }
    ipc.broadcast(settingsEvent());
    changed();
    return null;
  }
  // Import and reset change many keys at once: the file is saved once, then each changed key applies as a `set` of it.
  // An error leaves the values and the file unchanged.
  function replaceAll(next, client) {
    if (next.error) return refuse(client, next.error);
    try { settingsStore.save(next.values, settingsFile); } catch (e) { return refuse(client, 'The settings were not saved. ' + e.message); }
    const old = values;
    values = next.values;
    const keys = Object.keys(values).filter((k) => k !== 'keys' && !Object.is(old[k], values[k]));
    // One binds file write covers all key changes.
    const key = Object.keys(values.keys).find((k) => old.keys?.[k] !== values.keys[k]);
    if (key) keys.push('keys.' + key);
    for (const k of keys) {
      try { apply(k, client); } catch (e) { applyFailed(client, e?.message || 'The new setting did not apply.'); }
    }
    ipc.broadcast(settingsEvent());
    changed();
  }

  // ---- Sign in; the key goes to the provider part only, never to a log ----
  const signing = new Set();
  const loginError = (client, message) => ipc.reply(client, { ev: 'error', source: 'login', message });
  async function account(name, client) {
    if (!providers) return loginError(client, noAgent);
    try { ipc.reply(client, { ev: 'login', provider: name, ...(await providers.loginStatus(name)) }); }
    catch (e) { loginError(client, `The sign-in state of ${name} is not known: ${e?.message || 'no answer.'}`); }
  }
  async function signIn({ provider: name, method, apiKey }, client) {
    if (!providers) return loginError(client, noAgent);
    if (signing.has(name)) return loginError(client, `A sign-in to ${name} already runs.`);
    signing.add(name);
    try {
      await providers.login(name, { method, apiKey, onUrl: (url) => ipc.reply(client, { ev: 'login_url', provider: name, url: String(url) }) });
      const ev = { ev: 'login', provider: name, ...(await providers.loginStatus(name)) };
      ipc.broadcast(ev);
      if (!ipc.subscribed.has(client)) ipc.reply(client, ev);
      // The `keys` field of the settings event follows a stored key.
      if (method === 'apiKey') ipc.broadcast(settingsEvent());
    } catch (e) {
      const why = String(e?.message || 'it failed.');
      loginError(client, `The sign-in to ${name} did not finish: ${apiKey ? why.split(apiKey).join('[key]') : why}`);
    } finally { signing.delete(name); }
  }

  // Removes the stored key of a provider of the Pilot loop. Claude and Codex sign out in their own CLI, not here.
  async function signOut(name, client) {
    if (!providers) return loginError(client, noAgent);
    try {
      await providers.logout(name);
      const ev = { ev: 'login', provider: name, ...(await providers.loginStatus(name)) };
      ipc.broadcast(ev);
      if (!ipc.subscribed.has(client)) ipc.reply(client, ev);
      ipc.broadcast(settingsEvent());
    } catch (e) { loginError(client, `The sign-out of ${name} did not finish: ${e?.message || 'it failed.'}`); }
  }

  // ---- History, memory and app notes (src/memory.js); the fields are checked in ipc.js ----
  // The app in front when a request goes out: its note goes with the request. Only asked when a note exists, so a
  // request without notes goes out at once.
  // A stop said during the focus wait wins: the request it stopped does not go out after it.
  function focused(go) {
    if (!memory.notes.length || !desk.focusedApp) { memory.app = null; return go(); }
    const gen = stops;
    const wait = new Promise((resolve) => setTimeout(resolve, FOCUS_WAIT_MS, null).unref());
    return Promise.race([Promise.resolve().then(() => desk.focusedApp()), wait]).catch(() => null)
      .then((f) => { if (gen !== stops) return; memory.app = typeof f?.app === 'string' ? f.app : null; return go(); });
  }
  const pruneTimer = setInterval(() => memory.prune(), PRUNE_MS).unref();
  const memoryError = (client, message) => ipc.reply(client, { ev: 'error', source: 'memory', message });
  // A change goes to every subscriber, and to the client that asked when it does not get the events.
  const tell = (client, ev) => { ipc.broadcast(ev); if (!ipc.subscribed.has(client)) ipc.reply(client, ev); };
  const sameDay = (at, day) => new Date(at).toLocaleDateString('sv') === day;
  async function remember(cmd, client) {
    try {
      switch (cmd.cmd) {
        case 'history': {
          const { items, more } = await memory.history({ query: cmd.query, limit: cmd.limit, before: cmd.before });
          return ipc.reply(client, { ev: 'history', query: cmd.query ?? '', items, more });
        }
        case 'history_clear': {
          // After the day log lines that wait, so none of them comes back after the clear.
          const done = writing.then(() => memory.clearHistory(cmd.scope, cmd.id));
          writing = done.catch(() => {});
          const { removed, from, to } = await done;
          const gone = (item) => cmd.scope === 'all' || (cmd.scope === 'day' ? sameDay(item.at, cmd.id) : item.at >= from && item.at <= to);
          for (let i = log.length - 1; i >= 0; i--) if (gone(log[i])) log.splice(i, 1);
          return tell(client, { ev: 'history_cleared', scope: cmd.scope, ...(cmd.id && { id: cmd.id }), removed });
        }
        case 'memory_list': return ipc.reply(client, { ev: 'memory', ...memory.list() });
        case 'memory_forget': memory.forget(cmd.id); return tell(client, { ev: 'memory', ...memory.list() });
        case 'memory_clear': memory.clear(); return tell(client, { ev: 'memory', ...memory.list() });
        case 'notes_list': return ipc.reply(client, { ev: 'notes', notes: memory.notes });
        case 'notes_set': memory.setNote(cmd.app, cmd.text); return tell(client, { ev: 'notes', notes: memory.notes });
        case 'notes_delete': memory.deleteNote(cmd.app); return tell(client, { ev: 'notes', notes: memory.notes });
      }
    } catch (e) {
      memoryError(client, e?.code ? 'The history files could not be changed. Nothing was deleted.' : String(e?.message || 'It failed.'));
    }
  }

  // ---- Voices and speech models (SPEC.md 1.0 voices): the voice list of the settings event, ensureModel, removeModel,
  // sampleVoice. ipc.js checks the form of an id; here it must name a model of the catalog (src/speech/models.js).
  const MODEL_COMMANDS = ['ensureModel', 'removeModel', 'sampleVoice'];
  // A Pilot Cloud voice id has the form of a local one; the server list is cut to this many.
  const CLOUD_VOICE = /^[\w.:+-]{1,80}$/, CLOUD_VOICES_MAX = 50;
  const catalog = () => {
    try { const list = speechApi?.models?.list?.(); return Array.isArray(list) ? list : []; } catch { return []; }
  };
  // The Pilot Cloud voices, from its health route once per address and token. A failed read gives none and reads again
  // at the next settings event.
  let cloudVoices = [], cloudKey = null;
  function cloudVoiceList() {
    const c = values.speechEngine === 'cloud' ? cloud : null, key = c && `${values.cloudUrl}\n${values.cloudToken}`;
    if (key === cloudKey) return cloudVoices;
    cloudKey = key;
    cloudVoices = [];
    if (key) c.health().then(({ voices: list }) => {
      if (cloudKey !== key) return;
      cloudVoices = list.filter((v) => CLOUD_VOICE.test(v.id)).slice(0, CLOUD_VOICES_MAX).map((v) => ({ id: v.id, lang: 'mix',
        name: v.name.slice(0, 80), size: null, quality: null, installed: true, cloud: true }));
      if (cloudVoices.length) ipc.broadcast(settingsEvent());
    }, () => { if (cloudKey === key) cloudKey = null; });
    return cloudVoices;
  }
  function settingsEvent() {
    const local = catalog().filter((m) => m.kind === 'tts').map(({ id, lang, name, region, sex, quality, size, sizeMb, installed }) =>
      ({ id, lang, name, region, sex, quality, size, sizeMb, installed }));
    return { ...settingsStore.event(values, voices()), voices: [...local, ...cloudVoiceList()],
      commands: speechApi && speechMod ? MODEL_COMMANDS : [], providers: CATALOG, keys: storedKeys() };
  }
  // Whether each provider has a key (never the key); null when the keys file cannot be read.
  function storedKeys() {
    try { return hasKeys(); } catch { return null; }
  }
  // ---- The models of a provider (SPEC.md `models`): to the asking client only. One request per server at a time. ----
  const listing = new Map();
  async function providerModels(name, client) {
    if (!isCompat(name)) return ipc.reply(client, { ev: 'models', provider: name, models: settingsStore.fixedModels(name) });
    const job = name + '\n' + baseUrlOf(name, values);
    if (!listing.has(job)) listing.set(job, listModels(name, { values }).finally(() => listing.delete(job)));
    try { ipc.reply(client, { ev: 'models', provider: name, models: await listing.get(job) }); } catch (e) {
      ipc.reply(client, { ev: 'models', provider: name, models: [], error: redact(String(e?.message || 'The model list did not load.')) });
    }
  }
  // Download progress of every model (also the ones a listen or a reply loads), to every subscriber.
  function modelProgress({ id, received, total, status }) {
    ipc.broadcast({ ev: 'models', id, received, total, status });
  }
  const speechError = (client, message) => ipc.reply(client, { ev: 'error', source: 'speech', message: redact(String(message)) });
  let loading = null; // the id of the one download that runs
  async function modelCommand({ cmd, id }, client) {
    if (!speechApi || !speechMod) return speechError(client, 'Local speech is unavailable, so voices cannot be downloaded or played.');
    const asset = catalog().find((m) => m.id === id), cloudVoice = !asset && cloudVoiceList().find((v) => v.id === id);
    if (cloudVoice && cmd !== 'sampleVoice') return speechError(client, `${cloudVoice.name} is a Pilot Cloud voice. It needs no download.`);
    if (!asset && !cloudVoice) return speechError(client, `There is no speech model "${id}".`);
    if (asset && cmd !== 'ensureModel' && asset.kind !== 'tts') return speechError(client, `${asset.name} is not a voice.`);
    if (cmd === 'ensureModel') {
      if (loading) return speechError(client, `${loading === id ? asset.name : 'Another speech model'} is downloading. Wait until it is done.`);
      loading = id;
      try { await speechApi.models.ensure(id); } catch (e) {
        ipc.broadcast({ ev: 'models', id, received: 0, total: asset.size, status: 'error' });
        return speechError(client, `${asset.name} did not download. ${e?.message || ''}`.trim());
      } finally { loading = null; }
      return ipc.broadcast(settingsEvent());
    }
    if (cmd === 'removeModel') {
      if (loading === id) return speechError(client, `${asset.name} is downloading. Wait until it is done.`);
      // The voice settings that name it go back to their default ("auto": the best installed voice of the language).
      // The settings save first, and go back when the remove fails, so an error leaves both unchanged.
      const old = values, keys = ['voice', 'voiceEl'].filter((k) => values[k] === id);
      if (keys.length) {
        const next = { ...values };
        for (const k of keys) next[k] = settingsStore.defaults()[k];
        try { settingsStore.save(next, settingsFile); } catch (e) { return speechError(client, `${asset.name} was not removed. The settings were not saved. ${e.message}`); }
        values = next;
      }
      try { await speechApi.models.remove(id); } catch (e) {
        if (keys.length) { values = old; try { settingsStore.save(old, settingsFile); } catch { /* the remove failed first */ } }
        return speechError(client, `${asset.name} was not removed. ${e?.message || ''}`.trim());
      }
      return ipc.broadcast(settingsEvent());
    }
    // sampleVoice: one short sentence in the voice's language, in the slot of the voice reply, so one sound plays at a
    // time and Stop, a new word or a new reply ends it.
    if (asset && !asset.installed) return speechError(client, `Download ${asset.name} first.`);
    hush();
    const ctl = reply = new AbortController();
    try {
      const { SAMPLES } = await import('./speech/tts.js');
      const lang = asset ? asset.lang : values.lang === 'el' ? 'el' : 'en';
      const { pcm, rate } = asset
        ? await speechApi.tts.speak(SAMPLES[lang], { lang, voice: id, rate: values.voiceRate, volume: values.voiceVolume })
        : await cloud.tts(SAMPLES[lang], { lang, voice: id, signal: ctl.signal });
      if (!ctl.signal.aborted) await speechMod.play(pcm, rate, { signal: ctl.signal });
    } catch (e) {
      if (!ctl.signal.aborted) speechError(client, `The sample did not play. ${e?.message || ''}`.trim());
    } finally { if (reply === ctl) reply = null; }
  }

  // ---- Commands ----
  const toggle = (on, now) => on === 'toggle' ? !now : on;
  // the key of one mode starts it and stops it; the key of the other mode while listening switches
  // the mode and keeps listening.
  const listenOn = ({ on, mode: want }) => on === 'toggle' && want && listening() ? want !== mode : toggle(on, listening());
  ipc.on('command', (cmd, client) => {
    try {
      switch (cmd.cmd) {
        case 'subscribe':
          ipc.subscribe(client);
          ipc.reply(client, state());
          ipc.reply(client, settingsEvent());
          for (const item of log.slice(-LOG_SENT)) ipc.reply(client, item);
          return;
        case 'status': return ipc.reply(client, state());
        case 'warm': warm(); return changed();
        case 'listen': {
          const on = listenOn(cmd), switched = cmd.mode && cmd.mode !== mode;
          if (cmd.mode) mode = cmd.mode;
          if (on && !listening()) { typedBefore = false; voice.start({ mode }); checkStt(); if (mode === 'agent') warm(); }
          // Dictate lasts one mic session: when the mic closes, the mode goes back to "Mode at start", so a dictate key
          // press or a tap on the mode pill never leaves later commands typed into a window instead of run.
          else if (!on) { relisten = false; voice.stop(); mode = values.mode; }
          else if (switched) { typedBefore = false; restart(); if (mode === 'agent') warm(); }
          return changed();
        }
        case 'mode': mode = cmd.mode; typedBefore = false; voice.retag({ mode }); return changed();
        case 'send': return toAgent(cmd.text);
        case 'stop':
          hush();
          dropTurn();
          relisten = false;
          (stops++, Promise.resolve()).then(() => agent.interrupt()).catch((e) => fail('agent', e?.message));
          voice.stop({ drop: true });
          mode = values.mode;
          return changed();
        case 'new':
          hush();
          dropTurn();
          Promise.resolve().then(() => { agent.reset(); agent.warm?.(); }).catch((e) => fail('agent', e?.message));
          awake();
          return changed();
        case 'settings': return void refreshMics().then(() => ipc.reply(client, settingsEvent()));
        case 'doctor': return runDoctor(client);
        case 'set': return set(cmd.key, cmd.value, client);
        case 'import': return replaceAll(settingsStore.imported(values, cmd.text, voices()?.map((v) => v.id) ?? null), client);
        case 'reset': return replaceAll({ values: settingsStore.reset(values) }, client);
        case 'loginStatus': return account(cmd.provider, client);
        case 'login': return signIn(cmd, client);
        case 'logout': return signOut(cmd.provider, client);
        case 'models': return void providerModels(cmd.provider, client);
        case 'peek':
          peek = toggle(cmd.on, peek);
          desk.setPeek(peek);
          return changed();
        case 'history': case 'history_clear': case 'memory_list': case 'memory_forget': case 'memory_clear':
        case 'notes_list': case 'notes_set': case 'notes_delete':
          return remember(cmd, client);
        case 'ensureModel': case 'removeModel': case 'sampleVoice':
          return modelCommand(cmd, client);
      }
    } catch (e) {
      fail('ipc', e?.message);
    }
  });

  await ipc.start();
  Promise.resolve().then(() => desk.start()).catch((e) => fail('desk', e?.message || 'The agent\'s desktop did not start.'));
  checkStt();
  refreshMics().then((list) => { if (list?.length) ipc.broadcast(settingsEvent()); });
  for (const w of warnings) note('error', w);

  let closed = false;
  // Read and check the auto speech model in the background (2-7 MiB), so the first listen after boot reads from cache.
  setTimeout(() => { if (!closed && values.speechEngine === 'local' && values.sttModel === 'auto') void speechApi?.stt?.preload?.()?.catch?.(() => {}); }, 1500).unref();
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    clearInterval(pruneTimer);
    hush();
    relisten = false;
    voice.stop();
    ipc.close();
    try { await agent.close(); } catch { /* closing anyway */ }
    await instant.close();
    try { desk.close(); } catch { /* closing anyway */ }
    await writing;
  }
  // Push mode: the app gives the mic audio (16 kHz mono Int16Array). Not a socket command.
  function feed(pcm) {
    if (audio !== null) throw new Error('feed needs push mode (audio: null).');
    voice.feed(pcm);
  }
  return { close, state, ipc, voice, get agent() { return agent; }, desk, log, feed, memory, mics, get settings() { return values; } };
}

// PILOT_STATE and PILOT_CDP_PORTS ("user,own") give a second instance its own state folder and browsers, like
// PILOT_RUNTIME its own socket.
export function instance(env = process.env) {
  const out = {};
  if (env.PILOT_STATE) out.stateDir = path.resolve(env.PILOT_STATE);
  if (env.PILOT_CDP_PORTS) {
    const [user, own] = env.PILOT_CDP_PORTS.split(',').map(Number);
    const port = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;
    if (!port(user) || !port(own) || user === own) throw new Error('PILOT_CDP_PORTS must be two different ports, like 9541,9542.');
    out.ports = { user, own };
  }
  return out;
}

async function main() {
  delete process.env.ANTHROPIC_API_KEY;
  const { values, audioCmd, warnings } = settingsStore.load(process.env.PILOT_CONFIG || settingsStore.FILE);
  for (const w of warnings) console.error('pilot:', w);
  const daemon = await createDaemon({ config: { audioCmd }, settings: values, warnings, ...instance(),
    ...(process.env.PILOT_CONFIG && { settingsFile: process.env.PILOT_CONFIG, bindsFile: null }) });
  const quit = () => daemon.close().then(() => process.exit(0), () => process.exit(1));
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  // One bad part or tool must not end the daemon: log it and keep running.
  process.on('uncaughtException', (e) => console.error('pilot: unexpected error:', e?.stack || e));
  process.on('unhandledRejection', (e) => console.error('pilot: unexpected rejection:', e?.stack || e));
  console.error('pilot: listening on', daemon.ipc.path);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('pilot: could not start:', e?.message || e); process.exit(1); });
}
