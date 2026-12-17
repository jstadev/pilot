// The daemon with the 1.0 parts: providers, speech, platform, push audio, voice reply, sign in.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon, replyLang, instance } from '../src/main.js';
import { startFakeCloud } from './fixtures/fake-cloud.mjs';

const CLI = new URL('../bin/pilot', import.meta.url).pathname;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-main-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeAgent extends EventEmitter {
  constructor({ provider, config, stateDir }) { super(); this.provider = provider; this.config = config; this.stateDir = stateDir; this.calls = []; }
  warm() {}
  send(text) { this.calls.push(['send', text]); }
  replace(text) { this.calls.push(['replace', text]); }
  interrupt() { this.calls.push(['interrupt']); }
  reset() { this.calls.push(['reset']); }
  configure(o) { this.calls.push(['configure', o]); }
  close() { this.calls.push(['close']); }
  get state() { return { agent: 'idle', session: null, model: this.config.model }; }
}
class FakeDesk extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; }
  start() { return Promise.resolve(); }
  close() {}
  get ownUp() { return true; }
  setPeek() {}
}
class FakeVoice extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.listening = false; this.state = 'off'; this.fed = []; }
  start(tag) { this.starts = (this.starts || 0) + 1; this.tag = tag; this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  retag(tag) { this.tag = tag; }
  setLang(lang) { this.opts.lang = lang; }
  feed(pcm) { this.fed.push(pcm); }
  stop() { if (!this.listening) return; this.listening = false; this.state = 'off'; this.emit('state', 'off'); }
}

// A speech module after the contract: tts.speak makes pcm, play holds it until the end or the abort.
function fakeSpeech({ ms = 300, speakFails = false } = {}) {
  const log = { spoken: [], played: [], aborted: [] };
  const mod = {
    log,
    createSpeech: async ({ dir }) => {
      log.dir = dir;
      return {
        stt: {}, models: {},
        tts: {
          voices: () => [{ id: 'el-1', lang: 'el', name: 'Rapunzelina', sizeMb: 60, installed: true }],
          speak: async (text, opts) => {
            if (speakFails) throw new Error('No voice model.');
            log.spoken.push([text, opts]);
            return { pcm: Int16Array.from([1, 2, 3]), rate: 22050 };
          },
        },
      };
    },
    play: (pcm, rate, { signal }) => new Promise((resolve) => {
      const item = { pcm: [...pcm], rate, done: false };
      log.played.push(item);
      const t = setTimeout(() => { item.done = true; resolve(); }, ms);
      signal.addEventListener('abort', () => { clearTimeout(t); log.aborted.push(item); resolve(); });
    }),
  };
  return mod;
}

function providers({ loginFails = false } = {}) {
  const made = [], logins = [];
  return {
    made, logins,
    createAgent: (o) => { const a = new FakeAgent(o); made.push(a); return a; },
    loginStatus: async (provider) => ({ signedIn: logins.some((l) => l[0] === provider), method: logins.find((l) => l[0] === provider)?.[1].method ?? null, account: null }),
    login: async (provider, { method, apiKey, onUrl }) => {
      if (loginFails) throw new Error(`The key ${apiKey} was refused.`);
      if (method === 'subscription') onUrl('https://example.test/oauth');
      await tick(20);
      logins.push([provider, { method, apiKey }]);
    },
  };
}

function client(file) {
  const sock = net.connect(file), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end; await tick(10)) { const e = events.find(pred); if (e) return e; }
    throw new Error('no matching event; got ' + JSON.stringify(events));
  };
  return { sock, events, until, send: (o) => sock.write(JSON.stringify(o) + '\n'), ready: new Promise((r) => sock.on('connect', r)) };
}

async function daemon(extra = {}) {
  const runtime = path.join(tmp(), 'run'), home = tmp();
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: path.join(home, 'b.lua'),
    provider: providers(), speech: fakeSpeech(), platform: null, Desk: FakeDesk, Voice: FakeVoice,
    ...extra });
  const c = client(path.join(runtime, 'ctl.sock'));
  await c.ready;
  c.send({ cmd: 'subscribe' });
  await c.until((e) => e.ev === 'settings');
  return { d, c, runtime, end: async () => { c.sock.destroy(); await d.close(); } };
}

test('replyLang: Greek letters speak Greek, the rest English', () => {
  assert.equal(replyLang('Άνοιξα το αρχείο.'), 'el');
  assert.equal(replyLang('Opened the file.'), 'en');
  assert.equal(replyLang('Το Spotify παίζει.'), 'el');
});

test('voice reply: done speaks the summary with the voice settings; a spoken word, Stop and a new turn cut it', async () => {
  const speech = fakeSpeech();
  const { d, c, end } = await daemon({ speech, settings: { ...(await import('../src/settings.js')).defaults(), voice: 'el-1', voiceRate: 1.2 } });
  try {
    assert.equal(speech.log.dir.endsWith('/models'), true);
    // The round trip: done -> tts.speak -> play to its end.
    d.agent.emit('done', { ok: true, summary: 'Άνοιξα το αρχείο.', ms: 900, firstMs: 300 });
    for (let i = 0; i < 100 && !speech.log.played[0]?.done; i++) await tick(10);
    assert.deepEqual(speech.log.spoken, [['Άνοιξα το αρχείο.', { lang: 'el', voice: { en: 'el-1', el: 'auto' }, rate: 1.2, volume: 1 }]]);
    assert.deepEqual(speech.log.played.map((p) => [p.pcm, p.rate, p.done]), [[[1, 2, 3], 22050, true]]);
    assert.deepEqual(speech.log.aborted, []);
    // A failed turn says nothing.
    d.agent.emit('done', { ok: false, summary: 'It failed.', ms: 100 });
    await tick(20);
    assert.equal(speech.log.spoken.length, 1);
    // Each way to cut a reply: a new word, a final part, Stop, a typed message, new session, a second reply.
    const cuts = [
      () => d.voice.emit('partial', 'wait'),
      () => d.voice.emit('final', { text: 'Wait', engine: 'live', tag: { mode: 'agent' } }),
      () => c.send({ cmd: 'stop' }),
      () => c.send({ cmd: 'send', text: 'next' }),
      () => c.send({ cmd: 'new' }),
      () => d.agent.emit('done', { ok: true, summary: 'Second.', ms: 1 }),
    ];
    for (const cut of cuts) {
      const n = speech.log.played.length;
      d.agent.emit('done', { ok: true, summary: 'Long answer.', ms: 1 });
      for (let i = 0; i < 100 && speech.log.played.length === n; i++) await tick(5);
      const playing = speech.log.played.at(-1);
      cut();
      for (let i = 0; i < 100 && !speech.log.aborted.includes(playing); i++) await tick(5);
      assert.ok(speech.log.aborted.includes(playing) && !playing.done, String(cut));
    }
    // An empty partial (the live text cleared) does not cut it.
    await tick(350);
    d.agent.emit('done', { ok: true, summary: 'Kept.', ms: 1 });
    for (let i = 0; i < 100 && speech.log.played.at(-1).pcm.length === 0; i++) await tick(5);
    await tick(20);
    d.voice.emit('partial', '');
    await tick(400);
    assert.equal(speech.log.played.at(-1).done, true);
    // voiceReply off: nothing is spoken, and turning it off cuts a running reply.
    d.agent.emit('done', { ok: true, summary: 'Off soon.', ms: 1 });
    await tick(30);
    const running = speech.log.played.at(-1);
    c.send({ cmd: 'set', key: 'voiceReply', value: false });
    await c.until((e) => e.ev === 'settings' && e.values.voiceReply === false);
    assert.ok(speech.log.aborted.includes(running));
    const n = speech.log.spoken.length;
    d.agent.emit('done', { ok: true, summary: 'Silent.', ms: 1 });
    await tick(30);
    assert.equal(speech.log.spoken.length, n);
  } finally { await end(); }
});

test('voice reply: a speech failure becomes an error event; voice must be an installed one', async () => {
  const { d, c, end } = await daemon({ speech: fakeSpeech({ speakFails: true }) });
  try {
    d.agent.emit('done', { ok: true, summary: 'Hi.', ms: 1 });
    const e = await c.until((x) => x.ev === 'error' && x.source === 'speech');
    assert.equal(e.message, 'The answer was not spoken: No voice model.');
    const s = await c.until((x) => x.ev === 'settings');
    // Each language lists its own installed voices: the Greek voice is a choice of voiceEl.
    assert.deepEqual(s.options.voiceEl.map((v) => v.value), ['auto', 'el-1']);
    assert.deepEqual(s.options.voice.map((v) => v.value), ['auto']);
    c.send({ cmd: 'set', key: 'voice', value: 'en-9' });
    const bad = await c.until((x) => x.ev === 'error' && x.source === 'settings');
    assert.equal(bad.message, 'The voice "en-9" is not installed.');
    c.send({ cmd: 'set', key: 'voiceEl', value: 'el-1' });
    await c.until((x) => x.ev === 'settings' && x.values.voiceEl === 'el-1');
  } finally { await end(); }
});

test('settings apply live: provider swaps the agent, answerLength and model configure it, speech settings go to voice', async () => {
  const prov = providers();
  const { d, c, end } = await daemon({ provider: prov });
  try {
    const first = d.agent;
    assert.deepEqual([first.provider, first.config.answerLength, first.config.model], ['claude', 'short', 'claude-opus-5-5']);
    c.send({ cmd: 'set', key: 'answerLength', value: 'detailed' });
    await c.until((e) => e.ev === 'settings' && e.values.answerLength === 'detailed');
    assert.deepEqual(first.calls.at(-1), ['configure', { model: 'claude-opus-5-5', effort: 'low', answerLength: 'detailed' }]);
    c.send({ cmd: 'set', key: 'provider', value: 'codex' });
    const s = await c.until((e) => e.ev === 'settings' && e.values.provider === 'codex');
    assert.equal(s.values.model, 'gpt-6-astra');
    assert.deepEqual(s.options.model, [{ value: 'gpt-6-astra', label: 'GPT-6 Astra' }]);
    await c.until((e) => e.ev === 'state' && e.model === 'gpt-6-astra');
    assert.equal(prov.made.length, 2);
    assert.deepEqual([d.agent.provider, d.agent.config.model, d.agent.config.answerLength], ['codex', 'gpt-6-astra', 'detailed']);
    assert.deepEqual(first.calls.at(-1), ['close']);
    assert.equal(first.listenerCount('done'), 0, 'the old agent reaches the feed no more');
    // The new agent is wired: its events reach the clients.
    d.agent.emit('text', 'from codex');
    await c.until((e) => e.ev === 'agent_text' && e.text === 'from codex');
    c.send({ cmd: 'send', text: 'hello' });
    await c.until((e) => e.ev === 'log' && e.text === 'hello');
    assert.deepEqual(d.agent.calls.filter((x) => x[0] === 'send'), [['send', 'hello']]);
    c.send({ cmd: 'set', key: 'speechEngine', value: 'cloud' });
    await c.until((e) => e.ev === 'settings' && e.values.speechEngine === 'cloud');
    c.send({ cmd: 'set', key: 'sttModel', value: 'turbo' });
    await c.until((e) => e.ev === 'settings' && e.values.sttModel === 'turbo');
    // Voice reads these options at each start; without a Pilot Cloud address and token it has no cloud client, and the
    // state says that speech is down.
    assert.deepEqual([d.voice.engine, d.voice.model, d.voice.cloud], ['cloud', 'turbo', undefined]);
    assert.equal(d.state().stt, 'down');
    assert.deepEqual([d.voice.opts.engine, d.voice.opts.model, d.voice.opts.source], ['local', 'auto', 'capture']);
    c.send({ cmd: 'set', key: 'lineHeight', value: 2 });
    await c.until((e) => e.ev === 'settings' && e.values.lineHeight === 2);
  } finally { await end(); }
});

test('a speech setting while listening applies at once: the mic restarts with the new model and keeps its mode', async () => {
  const { d, c, end } = await daemon();
  try {
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening);
    assert.equal(d.voice.starts, 1);
    c.send({ cmd: 'set', key: 'sttModel', value: 'small' });
    await c.until((e) => e.ev === 'settings' && e.values.sttModel === 'small');
    assert.deepEqual([d.voice.model, d.voice.starts, d.voice.listening, d.voice.tag], ['small', 2, true, { mode: 'dictate' }]);
    assert.equal(d.state().listening, true);
    // While the mic is off a change waits for the next start.
    c.send({ cmd: 'listen', on: false });
    await c.until((e) => e.ev === 'state' && !e.listening);
    c.send({ cmd: 'set', key: 'sttModel', value: 'turbo' });
    await c.until((e) => e.ev === 'settings' && e.values.sttModel === 'turbo');
    assert.deepEqual([d.voice.model, d.voice.starts, d.voice.listening], ['turbo', 2, false]);
  } finally { await end(); }
});

// A Pilot Cloud stand-in on this computer (test/fixtures/fake-cloud.mjs).
const cloudServer = (token) => startFakeCloud({ token, stt: { text: 'Open the mail.', lang: 'en' }, tts: { rate: 24000, pcm: Int16Array.from([7, 8, 9, 10]) } });

test('Pilot Cloud: the token stays in the 0600 file, the event shows only that it is set; speech and reply go to the cloud', async () => {
  const token = 'pc_' + 'A1b2C3d4E5'.repeat(4) + 'xyz', srv = await cloudServer(token), speech = fakeSpeech();
  const home = tmp(), settingsFile = path.join(home, 'config.json');
  const { d, c, end } = await daemon({ speech, settingsFile });
  try {
    const first = await c.until((e) => e.ev === 'settings');
    assert.deepEqual([first.values.cloudUrl, first.values.cloudToken], ['', false]);
    // Bad values: the error never repeats the token.
    c.send({ cmd: 'set', key: 'cloudToken', value: 'pc_short-secret-value' });
    const bad = await c.until((e) => e.ev === 'error' && e.source === 'settings');
    assert.ok(!bad.message.includes('short-secret'), bad.message);
    c.send({ cmd: 'set', key: 'cloudUrl', value: 'http://example.com' });
    await c.until((e) => e.ev === 'error' && /cloudUrl must be an https address/.test(e.message));
    c.send({ cmd: 'set', key: 'cloudUrl', value: srv.url + '/' });
    await c.until((e) => e.ev === 'settings' && e.values.cloudUrl === srv.url);
    c.send({ cmd: 'set', key: 'cloudToken', value: token });
    await c.until((e) => e.ev === 'settings' && e.values.cloudToken === true);
    c.send({ cmd: 'set', key: 'speechEngine', value: 'cloud' });
    await c.until((e) => e.ev === 'settings' && e.values.speechEngine === 'cloud');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).cloudToken, token);
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(c.events).includes(token), 'no event carries the token');
    // Speech to text: Voice gets a client with its stt(pcm, { lang }) call; a real HTTP round trip.
    assert.equal(d.voice.engine, 'cloud');
    assert.deepEqual(await d.voice.cloud.stt(new Int16Array(16000), { lang: 'en' }), { text: 'Open the mail.', lang: 'en' });
    const sent = srv.seen.filter((x) => x.path === '/v1/stt').at(-1);
    assert.deepEqual([sent.lang, sent.auth, sent.bytes], ['en', 'Bearer ' + token, 32000]);
    // The voice reply comes from Pilot Cloud and plays through the speech part.
    d.agent.emit('done', { ok: true, summary: 'Opened the mail.', ms: 1 });
    for (let i = 0; i < 100 && !speech.log.played.length; i++) await tick(10);
    assert.deepEqual(speech.log.played.map((p) => [p.pcm, p.rate]), [[[7, 8, 9, 10], 24000]]);
    assert.deepEqual(speech.log.spoken, [], 'the local voice is not used');
    // An empty token removes it: no cloud client, the local voice, and the state says that speech is down.
    const seen = c.events.length;
    c.send({ cmd: 'set', key: 'cloudToken', value: '' });
    await c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'settings' && e.values.cloudToken === false);
    assert.equal(d.voice.cloud, undefined);
    assert.equal(d.state().stt, 'down');
  } finally { await srv.close(); await end(); }
});

// Audit finding 4: the token followed a changed server address. Now a new origin (set or import) clears it.
test('Pilot Cloud: a cloudUrl of another origin clears the token, so the new server gets no Authorization header', async () => {
  const token = 'pc_' + 'A1b2C3d4E5'.repeat(4) + 'xyz', a = await cloudServer(token), b = await cloudServer(token), speech = fakeSpeech();
  const { d, c, end } = await daemon({ speech });
  try {
    for (const [key, value] of [['cloudUrl', a.url], ['cloudToken', token], ['speechEngine', 'cloud'], ['cloudUrl', b.url]]) {
      const seen = c.events.length;
      c.send({ cmd: 'set', key, value });
      await c.until((e) => c.events.indexOf(e) >= seen && e.ev === 'settings' && (key === 'cloudToken' ? e.values.cloudToken === true : e.values[key] === value));
    }
    assert.equal(c.events.at(-1).values.cloudToken, false, 'the token is gone');
    assert.equal(d.voice.cloud, undefined, 'no cloud client without a token');
    d.agent.emit('done', { ok: true, summary: 'Opened the mail.', ms: 1 });
    for (let i = 0; i < 100 && !speech.log.spoken.length; i++) await tick(10);
    assert.deepEqual(b.seen, [], 'the new server got no request and no token');
    // The settings import path: a new origin in the file clears the token too.
    const { imported } = await import('../src/settings.js');
    assert.equal(imported({ ...d.settings, cloudToken: token, cloudUrl: a.url }, JSON.stringify({ cloudUrl: b.url })).values.cloudToken, '');
    assert.equal(imported({ ...d.settings, cloudToken: token, cloudUrl: a.url }, JSON.stringify({ cloudUrl: a.url + '/' })).values.cloudToken, token);
  } finally { await a.close(); await b.close(); await end(); }
});

test('without the platform part, dictation says why and the agent desktop is down', async () => {
  const { d, c, end } = await daemon({ platform: null, Desk: undefined });
  try {
    assert.equal(d.state().own, 'down');
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening);
    d.voice.emit('final', { text: 'Hello', engine: 'local', tag: d.voice.tag });
    const e = await c.until((x) => x.ev === 'error' && x.source === 'desk');
    assert.equal(e.message, 'The platform part (src/platform/index.js) is missing, so Pilot cannot type or use the desktop.');
  } finally { await end(); }
});

test('an old option is refused before any part starts', async () => {
  await assert.rejects(createDaemon({ runtime: path.join(tmp(), 'run'), Agent: FakeAgent, typeText: async () => '' }), /createDaemon has no option Agent, typeText\./);
});

test('instance: PILOT_STATE and PILOT_CDP_PORTS give a second instance its own folder and browser ports', () => {
  assert.deepEqual(instance({}), {});
  assert.deepEqual(instance({ PILOT_STATE: '/tmp/x/', PILOT_CDP_PORTS: '9541,9542' }), { stateDir: '/tmp/x', ports: { user: 9541, own: 9542 } });
  for (const bad of ['9541', '9541,9541', '80,9542', 'a,b', '9541,70000']) assert.throws(() => instance({ PILOT_CDP_PORTS: bad }), /two different ports/);
});

test('push mode: feed reaches voice; capture mode refuses feed', async () => {
  const pushed = await daemon({ audio: null });
  try {
    assert.equal(pushed.d.voice.opts.source, 'push');
    const pcm = new Int16Array(320);
    pushed.d.feed(pcm);
    assert.equal(pushed.d.voice.fed[0], pcm);
  } finally { await pushed.end(); }
  const capture = await daemon();
  try { assert.throws(() => capture.d.feed(new Int16Array(1)), /feed needs push mode/); } finally { await capture.end(); }
});

test('push mode: the app mic list stays; the system (pactl) list does not replace it', async () => {
  const bin = tmp();
  fs.writeFileSync(path.join(bin, 'pactl'), `#!/bin/sh\necho '[{"name":"alsa_input.pci-sys","description":"System mic"}]'\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  const { d, c, end } = await daemon({ audio: null });
  try {
    d.mics([{ id: 'b'.repeat(64), label: 'Headset' }]);
    await c.until((e) => e.ev === 'settings' && e.options.micDevice?.some((o) => o.label === 'Headset'), 10000);
    const seen = c.events.length;
    c.send({ cmd: 'settings' });
    const ev = await c.until((e) => e.ev === 'settings' && c.events.indexOf(e) >= seen, 10000);
    const labels = ev.options.micDevice.map((o) => o.label);
    assert.ok(labels.includes('Headset'), labels.join());
    assert.ok(!labels.includes('System mic'), 'a pactl id is not a Chromium deviceId');
  } finally { process.env.PATH = oldPath; await end(); }
});

test('missing parts: the daemon starts, the feed names each missing part, a message gets the reason', async () => {
  // A runtime with no src/providers, src/speech, src/platform: the real imports fail. A part that exists keeps its
  // stand-in, so the test starts no real agent process and loads no speech models.
  const has = (dir) => fs.existsSync(new URL(`../src/${dir}/index.js`, import.meta.url));
  const { d, c, end } = await daemon({ provider: has('providers') ? providers() : undefined, speech: has('speech') ? fakeSpeech() : undefined,
    platform: has('platform') ? null : undefined });
  try {
    const notes = c.events.filter((e) => e.ev === 'log' && e.kind === 'error').map((e) => e.text);
    for (const [name, file] of [['provider', 'providers'], ['speech', 'speech'], ['platform', 'platform']]) {
      if (fs.existsSync(new URL(`../src/${file}/index.js`, import.meta.url))) continue;
      assert.ok(notes.some((t) => t.startsWith(`The ${name} part (src/${file}/index.js) did not load`)), name + ': ' + JSON.stringify(notes));
    }
    if (!fs.existsSync(new URL('../src/providers/index.js', import.meta.url))) {
      c.send({ cmd: 'send', text: 'open the files' });
      const e = await c.until((x) => x.ev === 'error' && x.source === 'agent');
      assert.match(e.message, /The agent part is missing/);
      c.send({ cmd: 'loginStatus', provider: 'claude' });
      await c.until((x) => x.ev === 'error' && x.source === 'login');
      c.send({ cmd: 'set', key: 'model', value: 'claude-haiku-5-5' });
      await c.until((x) => x.ev === 'state' && x.model === 'claude-haiku-5-5');
      assert.equal(d.state().agent, 'idle');
    }
  } finally { await end(); }
});

test('platform part: its result is the desk, with the instance folder and ports; dictation types through it', async () => {
  const typed = [];
  const platform = { platform: (opts) => Object.assign(new FakeDesk(opts), { os: 'linux', typeText: async (t) => { typed.push(t); } }) };
  const ports = { user: 9541, own: 9542 };
  const { d, c, end } = await daemon({ platform, Desk: undefined, ports });
  try {
    assert.equal(d.desk.os, 'linux');
    assert.deepEqual([d.desk.opts.ports, d.desk.opts.stateDir, path.basename(d.desk.opts.runtime)], [ports, d.agent.stateDir, 'run']);
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening);
    d.voice.emit('final', { text: 'Hello', engine: 'scribe', tag: d.voice.tag });
    d.voice.emit('final', { text: 'world.', engine: 'scribe', tag: d.voice.tag });
    await c.until((e) => e.ev === 'typed' && e.text === ' world.');
    assert.deepEqual(typed, ['Hello', ' world.']);
  } finally { await end(); }
});

test('login and loginStatus over the socket; the key never comes back', async () => {
  const prov = providers();
  const { c, runtime, end } = await daemon({ provider: prov });
  const other = client(path.join(runtime, 'ctl.sock'));
  try {
    await other.ready;
    other.send({ cmd: 'loginStatus', provider: 'codex' });
    assert.deepEqual(await other.until((e) => e.ev === 'login'), { ev: 'login', provider: 'codex', signedIn: false, method: null, account: null });
    other.send({ cmd: 'login', provider: 'claude', method: 'subscription' });
    assert.deepEqual(await other.until((e) => e.ev === 'login_url'), { ev: 'login_url', provider: 'claude', url: 'https://example.test/oauth' });
    const done = await other.until((e) => e.ev === 'login' && e.provider === 'claude');
    assert.equal(done.signedIn, true);
    await c.until((e) => e.ev === 'login' && e.provider === 'claude' && e.method === 'subscription');
    assert.equal(c.events.some((e) => e.ev === 'login_url'), false, 'the URL goes to the asking client only');
    // Two sign-ins at once to one provider: the second is refused.
    other.send({ cmd: 'login', provider: 'codex', method: 'apiKey', apiKey: 'sk-test-0123456789' });
    other.send({ cmd: 'login', provider: 'codex', method: 'apiKey', apiKey: 'sk-test-0123456789' });
    const busy = await other.until((e) => e.ev === 'error' && e.source === 'login');
    assert.equal(busy.message, 'A sign-in to codex already runs.');
    await c.until((e) => e.ev === 'login' && e.provider === 'codex' && e.method === 'apiKey');
    assert.deepEqual(prov.logins.at(-1), ['codex', { method: 'apiKey', apiKey: 'sk-test-0123456789' }]);
    // Bad fields are refused by the socket.
    for (const bad of [{ cmd: 'login', provider: 'gemini', method: 'subscription' }, { cmd: 'login', provider: 'claude', method: 'apiKey' },
      { cmd: 'login', provider: 'claude', method: 'subscription', apiKey: 'sk-test-0123456789' }, { cmd: 'login', provider: 'claude', method: 'apiKey', apiKey: 'a b c d e f g h' },
      { cmd: 'loginStatus' }]) other.send(bad);
    await tick(100);
    assert.equal(other.events.filter((e) => e.ev === 'error' && e.source === 'ipc').length, 5);
    assert.ok(!JSON.stringify([...c.events, ...other.events]).includes('sk-test-0123456789'));
  } finally { other.sock.destroy(); await end(); }
});

test('a failed login says why without the key', async () => {
  const { c, end } = await daemon({ provider: providers({ loginFails: true }) });
  try {
    c.send({ cmd: 'login', provider: 'claude', method: 'apiKey', apiKey: 'sk-secret-999999' });
    const e = await c.until((x) => x.ev === 'error' && x.source === 'login');
    assert.equal(e.message, 'The sign-in to claude did not finish: The key [key] was refused.');
  } finally { await end(); }
});

const cli = (runtime, args, input) => new Promise((resolve) => {
  const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, PILOT_RUNTIME: runtime } },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  child.stdin.end(input ?? '');
});

test('CLI: login with a key from stdin, login-status, and decimal settings', async () => {
  const prov = providers();
  const { d, runtime, end } = await daemon({ provider: prov });
  try {
    const ok = await cli(runtime, ['login', 'codex', '--api-key'], 'sk-cli-0123456789\n');
    assert.deepEqual([ok.code, ok.stdout.trim()], [0, 'Signed in to codex with apiKey.']);
    assert.deepEqual(prov.logins.at(-1), ['codex', { method: 'apiKey', apiKey: 'sk-cli-0123456789' }]);
    const sub = await cli(runtime, ['login', 'claude']);
    assert.equal(sub.code, 0);
    assert.match(sub.stdout, /^Open this page to sign in: https:\/\/example\.test\/oauth\nSigned in to claude with subscription\.\n$/);
    const st = await cli(runtime, ['login-status', 'codex']);
    assert.deepEqual(JSON.parse(st.stdout), { provider: 'codex', signedIn: true, method: 'apiKey', account: null });
    assert.equal((await cli(runtime, ['login', 'gemini'])).code, 2);
    assert.equal((await cli(runtime, ['login', 'codex', '--api-key'], '')).code, 2);
    assert.equal((await cli(runtime, ['set', 'lineHeight', '1.8'])).code, 0);
    assert.equal((await cli(runtime, ['set', 'voiceRate', '0.9'])).code, 0);
    assert.deepEqual([d.settings.lineHeight, d.settings.voiceRate], [1.8, 0.9]);
    // The Pilot Cloud token comes on stdin only; the CLI prints nothing of it.
    const token = 'pc_' + 'Zz9_-'.repeat(8) + 'abc';
    const set = await cli(runtime, ['set', 'cloudToken'], token + '\n');
    assert.deepEqual([set.code, set.stdout.includes(token), d.settings.cloudToken], [0, false, token]);
    assert.equal((await cli(runtime, ['set', 'cloudToken', token])).code, 2);
    assert.equal((await cli(runtime, ['set', 'cloudToken'], '')).code, 0);
    assert.equal(d.settings.cloudToken, '');
  } finally { await end(); }
});

test('app instance: bindsFile null binds no keys, the agent gets the stateDir, the table has theme and number ranges', async () => {
  const prov = providers(), stateDir = tmp(), home = tmp(), runtime = path.join(tmp(), 'run');
  const d = await createDaemon({ runtime, stateDir, settingsFile: path.join(home, 'config.json'), bindsFile: null, provider: prov,
    speech: null, platform: null, Desk: FakeDesk, Voice: FakeVoice });
  const c = client(path.join(runtime, 'ctl.sock'));
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    const first = await c.until((e) => e.ev === 'settings');
    assert.equal(prov.made[0].stateDir, stateDir);
    assert.deepEqual([first.values.theme, first.options.theme.map((o) => o.value)], ['system', ['system', 'dark', 'light']]);
    assert.deepEqual([first.options.lineHeight, first.options.voiceRate, first.options.popupSeconds],
      [{ min: 1.2, max: 2, step: 0.1 }, { min: 0.8, max: 1.5, step: 0.1 }, { min: 2, max: 20, step: 1 }]);
    c.send({ cmd: 'set', key: 'keys.talk', value: 'SUPER + T' });
    await c.until((e) => e.ev === 'settings' && e.values.keys.talk === 'SUPER + T');
    c.send({ cmd: 'set', key: 'theme', value: 'light' });
    await c.until((e) => e.ev === 'settings' && e.values.theme === 'light');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).theme, 'light');
    assert.ok(!c.events.some((e) => e.ev === 'error' || (e.ev === 'log' && e.kind === 'error' && /bound|Hyprland/.test(e.text))), JSON.stringify(c.events));
    assert.deepEqual(fs.readdirSync(home), ['config.json'], 'no binds file appears');
    c.send({ cmd: 'set', key: 'theme', value: 'blue' });
    assert.match((await c.until((e) => e.ev === 'error')).message, /theme must be one of: system, dark, light\./);
  } finally { c.sock.destroy(); await d.close(); }
});

test('early start: a complete request goes before its final; the final goes only when the request changed', async () => {
  const { d, c, end } = await daemon();
  try {
    const agent = { mode: 'agent' };
    const say = (text, early) => d.voice.emit('final', { text, engine: 'local', tag: agent, ...(early ? { early } : {}) });
    d.voice.emit('early', { text: 'Open the weather.', tag: agent });
    say('open the weather', 'Open the weather.');
    d.voice.emit('early', { text: 'Open the weather.', tag: agent });
    say('Open the weather in Chania.', 'Open the weather.');
    // A stop word and dictation never go early; their finals take the usual path.
    d.voice.emit('early', { text: 'Stop.', tag: agent });
    say('Stop.', 'Stop.');
    d.voice.emit('early', { text: 'Dear Nikos, see you.', tag: { mode: 'dictate' } });
    await tick(20);
    assert.deepEqual(d.agent.calls, [['send', 'Open the weather.'], ['send', 'Open the weather.'],
      ['replace', 'Open the weather in Chania.'], ['interrupt']]);
    const you = (await c.until((e) => e.ev === 'log' && e.text === 'Open the weather in Chania.'));
    assert.equal(you.kind, 'you');
    assert.equal(c.events.filter((e) => e.ev === 'final').length, 3);
  } finally { await end(); }
});
