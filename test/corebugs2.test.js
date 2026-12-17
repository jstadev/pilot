// Review fixes of lane v6-corebugs2: speech language id, instant commands, model downloads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStt } from '../src/speech/recognizer.js';

const RATE = 16000, FRAME = RATE / 50;
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A CPU computer with Whisper small and base installed; every decode gives "text". lid: the language id loader.
function stt(dir, loadLid) {
  const models = {
    backends: [],
    list: () => ['small', 'base'].map((id) => ({ id, kind: 'stt', name: id, installed: true })),
    installedCpu: (id) => id === 'small' || id === 'base',
    ensure: async () => dir,
  };
  const load = async () => ({ device: 'cpu', accelerated: false, decode: async () => 'text', close() {} });
  return createStt(null, models, { speak: async () => { throw new Error('no voice'); } }, dir, 2, load, loadLid);
}

// Speech as 20 ms frames: loud for `on` seconds, then `off` seconds of silence.
async function say(rec, on, off = 0) {
  const loud = new Int16Array(FRAME).map((_, i) => (i % 2 ? 4000 : -4000));
  for (let i = 0; i < on * 50; i++) { rec.push(loud); await tick(); }
  for (let i = 0; i < off * 50; i++) { rec.push(new Int16Array(FRAME)); await tick(); }
}

test('auto: a pause prediction before 3 s does not fix the language; the final uses 3 s of audio', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const heard = [];
  // A short prefix sounds Italian, 3 s of the same speech are Greek (the case of the DETECT comment).
  const lid = async () => ({ identify: async (pcm) => { heard.push(pcm.length); return pcm.length >= 3 * RATE ? 'el' : 'it'; }, close() {} });
  const rec = stt(dir, lid).create({ model: 'small', lang: 'auto' });
  const final = once(rec, 'final');
  await say(rec, 1.2, 0.1);
  await say(rec, 3);
  await rec.end();
  const [{ lang }] = await final;
  assert.ok(heard[0] < 3 * RATE, `the prediction asked on ${heard[0]} samples`);
  assert.equal(heard.at(-1), 3 * RATE);
  assert.equal(lang, 'el');
});

test('auto: a language id helper that stopped loads again for the next utterance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let loads = 0, closed = 0;
  const lid = async () => {
    const n = ++loads;
    return {
      identify: async () => { if (n === 1) throw new Error('Speech helper stopped.'); return 'de'; },
      close() { closed++; },
    };
  };
  const speech = stt(dir, lid);
  const langs = [];
  for (let i = 0; i < 2; i++) {
    const rec = speech.create({ model: 'small', lang: 'auto' });
    const final = once(rec, 'final');
    await say(rec, 1);
    await rec.end();
    langs.push((await final)[0].lang);
    await tick();
  }
  assert.deepEqual(langs, [null, 'de']);
  assert.equal(loads, 2);
  assert.equal(closed, 1);
});

test('instant: "type" or "γράψε" with a thing of something goes to the agent; plain words still type', async () => {
  const { match } = await import('../src/instant.js');
  for (const text of ['γράψε περίληψη του άρθρου', 'type summary of this article', 'γράψε απάντηση της Μαρίας']) {
    assert.equal(match(text, { os: 'linux' }), null, text);
  }
  assert.equal(match('γράψε καλημέρα', { os: 'linux' }).input.text, 'καλημέρα');
  assert.equal(match('type "out of office"', { os: 'linux' }).input.text, 'out of office');
  assert.equal(match('open bank of america', { os: 'linux' }), null);
});

test('doctor: a chosen speech model that is not installed fails the models check', async () => {
  const { doctor } = await import('../src/doctor.js');
  const { defaults } = await import('../src/settings.js');
  const list = () => [{ id: 'small', kind: 'stt', name: 'Whisper small', installed: true },
    { id: 'turbo', kind: 'stt', name: 'Whisper turbo', installed: false }, { id: 'vad', kind: 'vad', installed: true }];
  const run = (sttModel) => doctor({ os: 'linux', values: { ...defaults(), sttModel }, stateDir: tmpdir(), speech: { models: { list } },
    providers: { loginStatus: async () => ({ signedIn: true }) }, fetch: async () => ({ ok: true, status: 200 }),
    statfs: async () => ({ bavail: 2 ** 30, bsize: 4096 }), which: async () => true, mics: async () => [{ id: 'mic', label: 'Mic' }] })
    .then((checks) => checks.find((c) => c.id === 'models'));
  const turbo = await run('turbo');
  assert.equal(turbo.status, 'fail');
  assert.match(turbo.text, /Whisper turbo is not installed/);
  assert.equal((await run('small')).status, 'ok');
  assert.equal((await run('auto')).status, 'ok');
});

test('auto: Greek text is reported as Greek when the language id names another language', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const models = { backends: [], list: () => [{ id: 'small', kind: 'stt', name: 'small', installed: true }],
    installedCpu: () => true, ensure: async () => dir };
  const load = async () => ({ device: 'cpu', accelerated: false, decode: async () => 'Στείλε στο Slack channel το link', close() {} });
  const rec = createStt(null, models, {}, dir, 2, load, async () => ({ identify: async () => 'fi', close() {} }))
    .create({ model: 'small', lang: 'auto' });
  const final = once(rec, 'final');
  await say(rec, 1);
  await rec.end();
  assert.equal((await final)[0].lang, 'el');
});

test('a model download that stalls ends with a clear error, keeps its bytes and resumes', async (t) => {
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { readFile, stat } = await import('node:fs/promises');
  const { download } = await import('../src/speech/models.js');
  const dir = await mkdtemp(join(tmpdir(), 'pilot-dl-'));
  const file = join(dir, 'model.part'), data = Buffer.from('model contents');
  const open = new Set();
  const server = createServer((req, res) => {
    if (!req.headers.range) { res.writeHead(200, { 'Content-Length': data.length }); return res.write(data.subarray(0, 5)); } // then nothing
    res.writeHead(206, { 'Content-Range': `bytes 5-13/14` });
    res.end(data.subarray(5));
  });
  server.on('connection', (s) => { open.add(s); s.on('close', () => open.delete(s)); });
  server.listen(0, '127.0.0.1');
  t.after(async () => { for (const s of open) s.destroy(); server.close(); await rm(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const asset = { url: `http://127.0.0.1:${server.address().port}/`, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  const start = Date.now();
  await assert.rejects(download(asset, file, () => {}, { stallMs: 300 }), /stalled\. Retry to resume/);
  assert.ok(Date.now() - start < 5000);
  assert.equal((await stat(file)).size, 5);
  await download(asset, file, () => {}, { stallMs: 300 });
  assert.deepEqual(await readFile(file), data);
});

// A recognizer whose decodes record [samples, language] and give `text`; lid: the language id loader.
function recorder(dir, text, lid, calls) {
  const models = { backends: [], list: () => [{ id: 'small', kind: 'stt', name: 'small', installed: true }],
    installedCpu: () => true, ensure: async () => dir };
  const load = async () => ({ device: 'cpu', accelerated: false, close() {},
    decode: async (pcm, lang) => { calls.push([pcm.length, lang]); return text; } });
  return createStt(null, models, {}, dir, 2, load, lid).create({ model: 'small', lang: 'auto' });
}

test('auto: the final waits for the 3 s language id that is still running', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const lid = async () => ({ close() {}, identify: async (pcm) => {
    if (pcm.length < 3 * RATE) return 'it';
    await new Promise((resolve) => setTimeout(resolve, 200));
    return 'de';
  } });
  const rec = recorder(dir, 'Guten Morgen', lid, calls);
  const final = once(rec, 'final');
  await say(rec, 1.2, 0.1);
  await say(rec, 2);
  // A partial after 3 s starts the 3 s language id; the speaker stops while it runs.
  await new Promise((resolve) => setTimeout(resolve, 120));
  await say(rec, 0.1);
  await rec.end();
  assert.equal((await final)[0].lang, 'de');
  assert.deepEqual(calls.at(-1), [3.4 * RATE, 'de']);
});

test('auto: Greek partials overrule a language id that names another language', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const rec = recorder(dir, 'Στείλε στο Slack channel', async () => ({ close() {}, identify: async () => 'fi' }), calls);
  const final = once(rec, 'final');
  await say(rec, 3.5);
  await rec.end();
  assert.equal((await final)[0].lang, 'el');
  assert.deepEqual(calls.at(-1), [3.5 * RATE, 'el']);
});
