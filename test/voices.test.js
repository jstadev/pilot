// Voices and speech models over the control socket (SPEC.md "Voices and speech models"): the voice list and commands of
// the settings event, ensureModel with a real HTTP download (a local registry and the download of src/speech/models.js),
// removeModel, sampleVoice, the Pilot Cloud voices, and bad ids.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDaemon } from '../src/main.js';
import { validate } from '../src/ipc.js';
import { download } from '../src/speech/models.js';
import { SAMPLES } from '../src/speech/tts.js';
import * as settingsStore from '../src/settings.js';
import { connect } from '../app/bridge.js';

const dirs = [], servers = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-voices-')); dirs.push(d); return d; };
after(() => { dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); servers.forEach((s) => s.close()); });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeAgent extends EventEmitter {
  constructor({ config }) { super(); this.config = config; }
  warm() {} send() {} replace() {} interrupt() {} reset() {} configure() {} close() {}
  get state() { return { agent: 'idle', session: null, model: this.config.model }; }
}
class FakeDesk extends EventEmitter {
  start() { return Promise.resolve(); }
  close() {}
  get ownUp() { return false; }
  setPeek() {}
}
class FakeVoice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'off'; }
  start() {} stop() {} retag() {} setLang() {}
}
const provider = { createAgent: (o) => new FakeAgent(o), loginStatus: async () => ({}), login: async () => {} };

// A model registry on 127.0.0.1: each file goes out in 4 parts, 60 ms apart, so a download takes a moment.
async function registry(files) {
  const server = http.createServer(async (req, res) => {
    const body = files[req.url.slice(1)];
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': body.length });
    const part = Math.ceil(body.length / 4);
    for (let at = 0; at < body.length; at += part) { res.write(body.subarray(at, at + part)); await tick(60); }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

// The speech part after models.list/ensure/remove over a small catalog, and ensure downloads with
// the real download() of src/speech/models.js (sha256 check, .part file, progress).
function fakeSpeech({ base, files, installed = [] }) {
  const log = { spoken: [], played: [], aborted: [] };
  const sha = (id) => createHash('sha256').update(files[id] ?? '').digest('hex');
  const catalog = [
    { id: 'en_US-a-medium', kind: 'tts', name: 'Anna', lang: 'en', region: 'US', sex: 'female', quality: 'medium' },
    { id: 'el_GR-b-low', kind: 'tts', name: 'Bia', lang: 'el', region: 'GR', sex: 'female', quality: 'low' },
    { id: 'en_GB-bad-medium', kind: 'tts', name: 'Bad', lang: 'en', region: 'GB', sex: 'male', quality: 'medium' },
    { id: 'tiny', kind: 'stt', name: 'Whisper tiny' },
  ];
  const mod = {
    log,
    createSpeech: async ({ dir, onProgress }) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const has = (id) => fs.existsSync(path.join(dir, id));
      for (const id of installed) fs.writeFileSync(path.join(dir, id), 'model');
      const list = () => catalog.map((a) => ({ ...a, size: (files[a.id] ?? Buffer.alloc(1000)).length,
        sizeMb: 1, installed: has(a.id) }));
      return {
        stt: {},
        tts: {
          voices: () => list().filter((m) => m.kind === 'tts'),
          speak: async (text, opts) => { log.spoken.push([text, opts]); return { pcm: Int16Array.from([1, 2]), rate: 22050 }; },
        },
        models: {
          list,
          async ensure(id) {
            const size = files[id].length;
            // The catalog has the sha256 of the good file; "bad" serves other bytes.
            const asset = { url: `${base}/${id}`, size, sha256: id.includes('bad') ? sha('none') : sha(id) };
            const file = path.join(dir, id + '.part');
            await download(asset, file, (received) => onProgress({ id, received, total: size, status: 'downloading' }));
            onProgress({ id, received: size, total: size, status: 'installing' });
            fs.renameSync(file, path.join(dir, id));
            onProgress({ id, received: size, total: size, status: 'ready' });
          },
          async remove(id) { fs.rmSync(path.join(dir, id), { force: true }); },
        },
      };
    },
    play: (pcm, rate, { signal }) => new Promise((resolve) => {
      const item = { rate, done: false };
      log.played.push(item);
      const t = setTimeout(() => { item.done = true; resolve(); }, 300);
      signal.addEventListener('abort', () => { clearTimeout(t); log.aborted.push(item); resolve(); });
    }),
  };
  return mod;
}

function client(file) {
  const sock = net.connect(file), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end; await tick(10)) { const e = events.find(pred); if (e) return e; }
    throw new Error('no matching event; got ' + JSON.stringify(events.map((e) => e.ev)));
  };
  return { sock, events, until, send: (o) => sock.write(JSON.stringify(o) + '\n'), ready: new Promise((r) => sock.on('connect', r)) };
}

async function daemon({ speech, settings = {} }) {
  const runtime = path.join(tmp(), 'run'), home = tmp(), settingsFile = path.join(home, 'config.json');
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile, bindsFile: null, provider, speech, platform: null,
    Desk: FakeDesk, Voice: FakeVoice, settings: { ...settingsStore.defaults(), ...settings } });
  const c = client(path.join(runtime, 'ctl.sock'));
  await c.ready;
  c.send({ cmd: 'subscribe' });
  await c.until((e) => e.ev === 'settings');
  // A second client that does not subscribe: it asks, and only it gets its errors.
  const other = client(path.join(runtime, 'ctl.sock'));
  await other.ready;
  return { d, c, other, settingsFile, end: async () => { c.sock.destroy(); other.sock.destroy(); await d.close(); } };
}

const lastSettings = (c) => c.events.filter((e) => e.ev === 'settings').at(-1);

test('ipc: the model commands take one id of 1 to 80 safe characters', () => {
  for (const cmd of ['ensureModel', 'removeModel', 'sampleVoice']) {
    assert.deepEqual(validate({ cmd, id: 'en_US-kristin-medium' }), { cmd: { cmd, id: 'en_US-kristin-medium' } });
    for (const id of [undefined, '', 'x'.repeat(81), '../etc', 'a b', 'a/b', 7, null, ['a'], 'é']) {
      assert.equal(validate({ cmd, id }).error, 'id must be the id of a speech model or a voice, at most 80 characters.', `${cmd} ${id}`);
    }
    assert.match(validate({ cmd, id: 'a', path: '/tmp' }).error, /takes no field "path"/);
  }
  // The confirm command keeps its own sentence.
  assert.equal(validate({ cmd: 'confirm', id: 'x', allow: true }).error, 'id must be the id of a confirm event.');
});

test('settings event: the voices of the catalog and the commands; no speech part gives none', async () => {
  const files = { 'en_US-a-medium': Buffer.alloc(5000, 1) };
  const { c, end } = await daemon({ speech: fakeSpeech({ base: 'http://127.0.0.1:9', files, installed: ['el_GR-b-low'] }) });
  try {
    const s = lastSettings(c);
    assert.deepEqual(s.commands, ['ensureModel', 'removeModel', 'sampleVoice']);
    assert.deepEqual(s.voices.map((v) => [v.id, v.lang, v.installed]), [['en_US-a-medium', 'en', false], ['el_GR-b-low', 'el', true], ['en_GB-bad-medium', 'en', false]]);
    assert.deepEqual(Object.keys(s.voices[0]), ['id', 'lang', 'name', 'region', 'sex', 'quality', 'size', 'sizeMb', 'installed']);
    assert.equal(s.voices[0].size, 5000);
  } finally { await end(); }
  const bare = await daemon({ speech: null });
  try {
    const s = lastSettings(bare.c);
    assert.deepEqual([s.voices, s.commands], [[], []]);
    bare.other.send({ cmd: 'ensureModel', id: 'en_US-a-medium' });
    const e = await bare.other.until((x) => x.ev === 'error');
    assert.deepEqual(e, { ev: 'error', source: 'speech', message: 'Local speech is unavailable, so voices cannot be downloaded or played.' });
  } finally { await bare.end(); }
});

test('ensureModel: a real download over HTTP with progress, one at a time, then installed; errors to the asker only', async () => {
  const files = { 'en_US-a-medium': Buffer.alloc(40000, 7), 'el_GR-b-low': Buffer.alloc(20000, 3), 'en_GB-bad-medium': Buffer.alloc(3000, 9) };
  const base = await registry(files);
  const speech = fakeSpeech({ base, files });
  const { c, other, end } = await daemon({ speech });
  try {
    const t0 = Date.now();
    other.send({ cmd: 'ensureModel', id: 'en_US-a-medium' });
    await c.until((e) => e.ev === 'models' && e.status === 'downloading');
    // A second download while one runs: refused, to that client only.
    other.send({ cmd: 'ensureModel', id: 'el_GR-b-low' });
    const busy = await other.until((e) => e.ev === 'error');
    assert.deepEqual(busy, { ev: 'error', source: 'speech', message: 'Another speech model is downloading. Wait until it is done.' });
    other.send({ cmd: 'ensureModel', id: 'en_US-a-medium' });
    await other.until((e) => e.ev === 'error' && e.message === 'Anna is downloading. Wait until it is done.');
    const done = await c.until((e) => e.ev === 'settings' && e.voices.find((v) => v.id === 'en_US-a-medium').installed);
    console.log(`ensureModel round trip of 40 KB: ${Date.now() - t0} ms`);
    assert.ok(done);
    const progress = c.events.filter((e) => e.ev === 'models');
    assert.deepEqual(progress[0], { ev: 'models', id: 'en_US-a-medium', received: 0, total: 40000, status: 'downloading' });
    assert.deepEqual(progress.slice(-2).map((e) => [e.status, e.received]), [['installing', 40000], ['ready', 40000]]);
    assert.equal(c.events.some((e) => e.ev === 'error'), false, 'the subscriber gets no error of the other client');

    // A download that fails its sha256 check: a models error event, an error to the asker, nothing installed.
    other.send({ cmd: 'ensureModel', id: 'en_GB-bad-medium' });
    const failed = await other.until((e) => e.ev === 'error' && e.message.startsWith('Bad did not download.'));
    assert.equal(failed.message, 'Bad did not download. The speech model failed its SHA-256 check. Retry the download.');
    await c.until((e) => e.ev === 'models' && e.status === 'error' && e.id === 'en_GB-bad-medium');
    assert.equal(lastSettings(c).voices.find((v) => v.id === 'en_GB-bad-medium').installed, false);
    // After a failure the next download runs.
    other.send({ cmd: 'ensureModel', id: 'el_GR-b-low' });
    await c.until((e) => e.ev === 'models' && e.id === 'el_GR-b-low' && e.status === 'ready');

    // Ids that pass the form check but name no model.
    for (const [msg, why] of [[{ cmd: 'ensureModel', id: 'en_US-nobody-low' }, 'There is no speech model "en_US-nobody-low".'],
      [{ cmd: 'removeModel', id: 'tiny' }, 'Whisper tiny is not a voice.'],
      [{ cmd: 'sampleVoice', id: 'tiny' }, 'Whisper tiny is not a voice.'],
      [{ cmd: 'ensureModel', id: '../../etc/passwd' }, 'id must be the id of a speech model or a voice, at most 80 characters.']]) {
      const n = other.events.length;
      other.send(msg);
      for (let i = 0; i < 200 && other.events.length === n; i++) await tick(5);
      assert.equal(other.events.at(-1).message, why);
    }
  } finally { await end(); }
});

test('ensureModel: the downloaded bytes on disk are the bytes of the registry', async () => {
  const files = { 'en_US-a-medium': Buffer.from(Array.from({ length: 30000 }, (_, i) => i % 251)) };
  const base = await registry(files);
  let modelsDir;
  const speech = fakeSpeech({ base, files });
  const create = speech.createSpeech;
  speech.createSpeech = (o) => { modelsDir = o.dir; return create(o); };
  const { c, other, end } = await daemon({ speech });
  try {
    other.send({ cmd: 'ensureModel', id: 'en_US-a-medium' });
    await c.until((e) => e.ev === 'models' && e.status === 'ready');
    assert.ok(fs.readFileSync(path.join(modelsDir, 'en_US-a-medium')).equals(files['en_US-a-medium']));
    assert.equal(fs.existsSync(path.join(modelsDir, 'en_US-a-medium.part')), false);
  } finally { await end(); }
});

test('removeModel: deletes the voice; a voice that is set goes back to auto in the saved settings', async () => {
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: ['en_US-a-medium', 'el_GR-b-low'] });
  const { c, other, settingsFile, end } = await daemon({ speech, settings: { voice: 'en_US-a-medium', voiceEl: 'el_GR-b-low' } });
  try {
    other.send({ cmd: 'removeModel', id: 'en_US-a-medium' });
    const s = await c.until((e) => e.ev === 'settings' && !e.voices.find((v) => v.id === 'en_US-a-medium').installed);
    assert.deepEqual([s.values.voice, s.values.voiceEl], ['auto', 'el_GR-b-low']);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).voice, 'auto');
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  } finally { await end(); }
});

test('removeModel: a failed remove leaves the voice setting and the file as they were', async () => {
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: ['el_GR-b-low'] });
  const create = speech.createSpeech;
  speech.createSpeech = async (o) => { const api = await create(o); api.models.remove = async () => { throw new Error('The folder is busy.'); }; return api; };
  const { d, other, settingsFile, end } = await daemon({ speech, settings: { voiceEl: 'el_GR-b-low' } });
  try {
    settingsStore.save(d.settings, settingsFile);
    other.send({ cmd: 'removeModel', id: 'el_GR-b-low' });
    const e = await other.until((x) => x.ev === 'error');
    assert.deepEqual(e, { ev: 'error', source: 'speech', message: 'Bia was not removed. The folder is busy.' });
    assert.equal(d.settings.voiceEl, 'el_GR-b-low');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).voiceEl, 'el_GR-b-low');
  } finally { await end(); }
});

test('sampleVoice: one sentence in the voice language at the voice settings; one at a time; Stop ends it', async () => {
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: ['el_GR-b-low', 'en_US-a-medium'] });
  const { c, other, end } = await daemon({ speech, settings: { voiceRate: 1.2, voiceVolume: 0.5 } });
  try {
    other.send({ cmd: 'sampleVoice', id: 'el_GR-b-low' });
    for (let i = 0; i < 100 && !speech.log.played.length; i++) await tick(5);
    assert.deepEqual(speech.log.spoken[0], [SAMPLES.el, { lang: 'el', voice: 'el_GR-b-low', rate: 1.2, volume: 0.5 }]);
    // A second sample ends the first.
    other.send({ cmd: 'sampleVoice', id: 'en_US-a-medium' });
    for (let i = 0; i < 100 && speech.log.played.length < 2; i++) await tick(5);
    assert.deepEqual(speech.log.spoken[1], [SAMPLES.en, { lang: 'en', voice: 'en_US-a-medium', rate: 1.2, volume: 0.5 }]);
    assert.deepEqual(speech.log.aborted, [speech.log.played[0]]);
    // Stop ends the sample that plays.
    c.send({ cmd: 'stop' });
    for (let i = 0; i < 100 && speech.log.aborted.length < 2; i++) await tick(5);
    assert.equal(speech.log.aborted[1], speech.log.played[1]);
    // A voice that is not downloaded.
    other.send({ cmd: 'sampleVoice', id: 'en_GB-bad-medium' });
    const e = await other.until((x) => x.ev === 'error');
    assert.deepEqual(e, { ev: 'error', source: 'speech', message: 'Download Bad first.' });
    assert.equal(speech.log.spoken.length, 2);
  } finally { await end(); }
});

test('cloud voices: with speechEngine cloud the health voices join the list, marked cloud; a sample goes to /v1/tts', async () => {
  const asked = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      asked.push([req.method, req.url, req.headers.authorization, body]);
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ready: true, voices: [{ id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah' }, { id: '../bad id', name: 'Bad' }, { id: 'x' }] }));
      }
      res.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' });
      res.end(Buffer.alloc(8));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const token = 'pc_' + 'A'.repeat(43);
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: [] });
  const { c, other, end } = await daemon({ speech, settings: { speechEngine: 'cloud', cloudToken: token, cloudUrl: `http://127.0.0.1:${server.address().port}`, lang: 'el' } });
  try {
    const s = await c.until((e) => e.ev === 'settings' && e.voices.some((v) => v.cloud));
    assert.deepEqual(s.voices.filter((v) => v.cloud), [{ id: 'EXAVITQu4vr4xnSDxMaL', lang: 'mix', name: 'Sarah', size: null, quality: null, installed: true, cloud: true }]);
    assert.equal(JSON.stringify(s).includes(token), false, 'the token never goes out');
    other.send({ cmd: 'sampleVoice', id: 'EXAVITQu4vr4xnSDxMaL' });
    for (let i = 0; i < 200 && !speech.log.played.length; i++) await tick(5);
    const tts = asked.find((a) => a[1] === '/v1/tts');
    assert.deepEqual(JSON.parse(tts[3]), { text: SAMPLES.el, lang: 'el', voice: 'EXAVITQu4vr4xnSDxMaL' });
    assert.equal(tts[2], 'Bearer ' + token);
    assert.equal(speech.log.played[0].rate, 24000);
    // A cloud voice has no download and no remove.
    other.send({ cmd: 'removeModel', id: 'EXAVITQu4vr4xnSDxMaL' });
    const e = await other.until((x) => x.ev === 'error');
    assert.equal(e.message, 'Sarah is a Pilot Cloud voice. It needs no download.');
    // Back to local: the cloud voices leave the list.
    c.send({ cmd: 'set', key: 'speechEngine', value: 'local' });
    const local = await c.until((x) => x.ev === 'settings' && x.values.speechEngine === 'local');
    assert.equal(local.voices.some((v) => v.cloud), false);
  } finally { await end(); }
});

// The app's voice rows (app/main.js removeModel, sampleVoice, doctor) run the daemon's commands through bridge.request:
// the answer comes back to the call, the subscribers get only the broadcasts.
test('bridge.request: removeModel and sampleVoice answer when their work ends; errors and bad input come back as { error }', async () => {
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: ['en_US-a-medium'] });
  let modelsDir;
  const create = speech.createSpeech;
  speech.createSpeech = (o) => { modelsDir = o.dir; return create(o); };
  const { d, c, end } = await daemon({ speech });
  const seen = [];
  const bridge = connect(d.ipc, (ev) => seen.push(ev));
  try {
    const t0 = Date.now();
    assert.equal(await bridge.request({ cmd: 'sampleVoice', id: 'en_US-a-medium' }), true);
    assert.ok(Date.now() - t0 >= 280, 'the answer waits for the end of the sample');
    assert.equal(speech.log.played[0].done, true);
    assert.deepEqual(await bridge.request({ cmd: 'sampleVoice', id: 'en_GB-bad-medium' }), { error: 'Download Bad first.' });
    assert.deepEqual(await bridge.request({ cmd: 'removeModel', id: 'nope' }), { error: 'There is no speech model "nope".' });
    assert.deepEqual(await bridge.request({ cmd: 'removeModel', id: '../x' }), { error: validate({ cmd: 'removeModel', id: '../x' }).error });
    assert.deepEqual(await bridge.request({ cmd: 'removeModel' }), { error: validate({ cmd: 'removeModel' }).error });
    // A real remove: the file goes, and the subscribers get the settings broadcast.
    assert.equal(fs.existsSync(path.join(modelsDir, 'en_US-a-medium')), true);
    assert.equal(await bridge.request({ cmd: 'removeModel', id: 'en_US-a-medium' }), true);
    assert.equal(fs.existsSync(path.join(modelsDir, 'en_US-a-medium')), false);
    await c.until((e) => e.ev === 'settings' && !e.voices.find((v) => v.id === 'en_US-a-medium').installed);
    assert.ok(!seen.some((e) => e.ev === 'error'), 'the errors of a request go to the request only');
  } finally { bridge.close(); await end(); }
});

test('bridge.request: doctor answers with its checks; a reply that never comes ends at the time limit', async () => {
  const speech = fakeSpeech({ base: 'http://127.0.0.1:9', files: {}, installed: [] });
  const { d, end } = await daemon({ speech });
  const bridge = connect(d.ipc, () => {});
  try {
    const r = await bridge.request({ cmd: 'doctor' }, (ev) => ev.ev === 'doctor', 15000);
    assert.equal(r.ev, 'doctor');
    assert.ok(r.checks.length >= 5);
    for (const c of r.checks) assert.ok(['ok', 'warn', 'fail'].includes(c.status) && typeof c.text === 'string', JSON.stringify(c));
    assert.deepEqual(await bridge.request({ cmd: 'status' }, (ev) => ev.ev === 'nothing', 50), { error: 'Pilot did not answer in time. Try again.' });
    bridge.close();
    assert.deepEqual(await bridge.request({ cmd: 'doctor' }), { error: 'Pilot is closing.' });
  } finally { bridge.close(); await end(); }
});
