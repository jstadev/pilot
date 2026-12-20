import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Voice, NO_CLOUD, createChunker, toFloat, toPcm, tidy, trimOverlap } from '../src/voice.js';
const noAt = (list) => { for (const e of list) assert.equal(typeof e.at, 'number'); return list.map(({ at, from, ...rest }) => rest); };

const RATE = 16000;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-voice-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tone = (s) => Float32Array.from({ length: Math.round(s * RATE) }, (_, i) => 0.3 * Math.sin(i / 3));
const quiet = (s) => new Float32Array(Math.round(s * RATE));
const concat = (list) => { const out = new Float32Array(list.reduce((a, x) => a + x.length, 0)); let o = 0; for (const x of list) { out.set(x, o); o += x.length; } return out; };

// A capture command that writes three spoken stretches with 1 s pauses as s16le PCM, then ends.
function source(dir) {
  const raw = path.join(dir, 'speech.raw'), script = path.join(dir, 'cat.cjs');
  fs.writeFileSync(raw, toPcm(concat([quiet(0.5), tone(1), quiet(1), tone(0.8), quiet(1), tone(1.2), quiet(1)])));
  fs.writeFileSync(script, `process.stdout.write(require('fs').readFileSync(${JSON.stringify(raw)}))`);
  return [process.execPath, script];
}

// A stand-in Pilot Cloud client (the adapter of src/main.js): answers part n with answer(n).
function fakeStt(answer) {
  const calls = [];
  return {
    calls,
    stt: (pcm, { lang }) => { const n = calls.push({ bytes: pcm.byteLength, lang }) - 1; return answer(n); },
  };
}
const later = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

function run(voice) {
  const ev = { state: [], final: [], error: [], level: 0 };
  voice.on('state', (s) => ev.state.push(s));
  voice.on('final', (f) => ev.final.push(f));
  voice.on('error', (m, s) => ev.error.push([s, m]));
  voice.on('level', (r) => { assert.ok(r >= 0 && r <= 1); ev.level++; });
  const t0 = Date.now();
  const done = new Promise((resolve) => voice.on('state', (s) => { if (s === 'off') { ev.ms = Date.now() - t0; resolve(ev); } }));
  voice.start();
  return done;
}

test('the chunker cuts speech into parts at pauses', () => {
  const parts = [];
  const c = createChunker({ onChunk: (p) => parts.push(p) });
  c.push(concat([quiet(0.5), tone(1), quiet(1), tone(0.5), quiet(1)]));
  c.flush();
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((p) => p.seq), [0, 1]);
  // Each part holds its speech and the pause after it.
  assert.ok(parts[0].samples.length >= RATE * 1.7 && parts[0].samples.length <= RATE * 2.6);
});

test('the chunker cuts a stretch without pause by 25 s, with overlap', () => {
  const parts = [];
  const c = createChunker({ onChunk: (p) => parts.push(p) });
  c.push(tone(30));
  c.flush();
  assert.ok(parts.length >= 2);
  assert.ok(parts[0].samples.length <= RATE * 25);
  assert.equal(parts[1].overlapMs, 300);
});

test('pcm conversion keeps the samples', () => {
  const s = Float32Array.from([0, 0.5, -0.5, 0.999]);
  const back = toFloat(toPcm(s));
  s.forEach((v, i) => assert.ok(Math.abs(back[i] - v) < 1e-3));
});

test('text helpers drop fillers and overlap words', () => {
  assert.equal(tidy('εεε Κάνε deploy το το branch'), 'Κάνε deploy το branch');
  assert.equal(trimOverlap('run the tests', 'the tests now'), 'now');
});

test('finals come in part order when answers come out of order', async () => {
  const dir = tmp();
  const stt = fakeStt((n) => later([300, 150, 0][n], { text: 'part ' + n }));
  const ev = await run(new Voice({ audioCmd: source(dir), cloud: stt, lang: 'el' }));
  assert.deepEqual(noAt(ev.final), [0, 1, 2].map((n) => ({ text: 'part ' + n, engine: 'cloud', tag: null })));
  assert.equal(stt.calls.length, 3);
  assert.ok(stt.calls.every((c) => c.lang === 'el' && c.bytes > RATE * 2));
  assert.ok(ev.state.includes('speech') && ev.state.includes('transcribing'));
  assert.equal(ev.state.at(-1), 'off');
  // The fake capture writes 6.5 s of audio at once: the level events stay at 10 per second at most.
  assert.ok(ev.level >= 1 && ev.level <= 10 * Math.ceil(ev.ms / 1000) + 1, `levels ${ev.level} in ${ev.ms} ms`);
  assert.deepEqual(ev.error, []);
});

test('an empty final is skipped, a failed part is an error, later parts still come', async () => {
  const dir = tmp();
  const stt = fakeStt((n) => n === 0 ? Promise.resolve({ text: '' })
    : n === 1 ? Promise.reject(Object.assign(new Error('Send 16 kHz mono 16-bit WAV audio.'), { status: 400 }))
      : Promise.resolve({ text: 'last' }));
  const ev = await run(new Voice({ audioCmd: source(dir), cloud: stt }));
  assert.deepEqual(noAt(ev.final), [{ text: 'last', engine: 'cloud', tag: null }]);
  assert.ok(ev.error.some(([s, m]) => s === 'stt' && m === 'A part did not transcribe. Send 16 kHz mono 16-bit WAV audio.'));
});

test('a server error is retried once', async () => {
  const dir = tmp();
  let failed = false;
  const stt = fakeStt((n) => {
    if (n === 0 && !failed) { failed = true; return Promise.reject(Object.assign(new Error('busy'), { status: 502 })); }
    return Promise.resolve({ text: 'ok' });
  });
  const ev = await run(new Voice({ audioCmd: source(dir), cloud: stt }));
  assert.equal(ev.final.length, 3);
  assert.equal(stt.calls.length, 4);
});

test('a missing capture command is an audio error and the voice goes off', async () => {
  const stt = fakeStt(() => Promise.resolve({ text: 'x' }));
  const v = new Voice({ audioCmd: ['/nonexistent/pw-record'], cloud: stt });
  const ev = await run(v);
  assert.equal(v.listening, false);
  assert.ok(ev.error.some(([s, m]) => s === 'audio' && /did not start/.test(m)));
});

test('stop closes the capture of a command that keeps running', async () => {
  const stt = fakeStt(() => Promise.resolve({ text: 'x' }));
  const v = new Voice({ audioCmd: [process.execPath, '-e', 'setInterval(() => process.stdout.write(Buffer.alloc(3200)), 100)'], cloud: stt });
  const done = run(v);
  await later(300);
  assert.equal(v.listening, true);
  v.stop();
  const ev = await done;
  assert.equal(v.listening, false);
  assert.deepEqual(ev.final, []);
  assert.ok(!ev.error.some(([s]) => s === 'audio'));
});

// A capture command that writes a spoken tone without end, 100 ms at a time.
const talking = [process.execPath, '-e', 'const b = Buffer.alloc(3200); for (let i = 0; i < 1600; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 3)), i * 2); setInterval(() => process.stdout.write(b), 100)'];

test('finals of a later listen session wait for every final of an earlier one', async () => {
  const dir = tmp();
  // The first session (calls 0-2) answers slowly; the second (calls 3-5) at once.
  const stt = fakeStt((n) => later(n < 3 ? [200, 200, 500][n] : 0, { text: 'part ' + n }));
  const v = new Voice({ audioCmd: source(dir), cloud: stt });
  const ev = { final: [] };
  v.on('final', (f) => ev.final.push(f));
  v.on('error', () => {});
  const done = new Promise((resolve) => v.on('state', (s) => { if (s === 'off' && ev.final.length === 6) resolve(); }));
  v.start({ mode: 'dictate' });
  while (v.listening) await later(10);
  v.start({ mode: 'agent' });
  await done;
  assert.deepEqual(ev.final.map((f) => f.text), [0, 1, 2, 3, 4, 5].map((n) => 'part ' + n));
  // Each final carries the tag of its own session.
  assert.deepEqual(ev.final.map((f) => f.tag.mode), ['dictate', 'dictate', 'dictate', 'agent', 'agent', 'agent']);
});

test('a part keeps the tag of the time it was queued; retag skips a stopping session', async () => {
  const stt = fakeStt(() => Promise.resolve({ text: 'x' }));
  const v = new Voice({ audioCmd: talking, cloud: stt });
  const finals = [];
  v.on('final', (f) => finals.push(f));
  v.on('error', () => {});
  const off = new Promise((resolve) => v.on('state', (s) => { if (s === 'off') resolve(); }));
  v.start({ mode: 'dictate' });
  await later(800);
  v.stop();
  v.retag({ mode: 'agent' });
  await off;
  assert.deepEqual(finals.map((f) => f.tag.mode), ['dictate']);
});

test('stop with drop emits no final of the stopped sessions', async () => {
  const stt = fakeStt(() => later(100, { text: 'x' }));
  const v = new Voice({ audioCmd: talking, cloud: stt });
  const finals = [];
  v.on('final', (f) => finals.push(f));
  v.on('error', () => {});
  const off = new Promise((resolve) => v.on('state', (s) => { if (s === 'off') resolve(); }));
  v.start({ mode: 'agent' });
  await later(800);
  v.stop({ drop: true });
  await off;
  await later(200);
  assert.deepEqual(finals, []);
  // The next session works as before.
  const next = new Promise((resolve) => v.on('final', resolve));
  v.start({ mode: 'agent' });
  await later(800);
  v.stop();
  assert.equal((await next).text, 'x');
});

test('the chunker ends a part after 400 ms of pause when set to it, and not at 700 ms', () => {
  const parts = (ms) => {
    const out = [];
    const c = createChunker({ onChunk: (p) => out.push(p), silenceMs: ms });
    c.push(concat([quiet(0.5), tone(1), quiet(0.5), tone(1), quiet(0.5)]));
    return out.length;
  };
  assert.equal(parts(700), 0);
  assert.equal(parts(400), 2);
});

test('setLang: later parts use the new language; an unknown language is refused', async () => {
  const stt = fakeStt(() => Promise.resolve({ text: 'x' }));
  const v = new Voice({ audioCmd: talking, cloud: stt });
  const finals = [];
  v.on('final', (f) => finals.push(f));
  v.on('error', () => {});
  const off = new Promise((resolve) => v.on('state', (s) => { if (s === 'off') resolve(); }));
  assert.throws(() => v.setLang('xx'), /Unknown dictation language/);
  v.start({ mode: 'dictate' });
  v.setLang('en');
  await later(800);
  v.stop();
  await off;
  assert.ok(stt.calls.length > 0);
  assert.deepEqual(stt.calls.map((c) => c.lang), stt.calls.map(() => 'en'));
  assert.deepEqual(finals.map((f) => f.text), ['x']);
});

test('the cloud engine without a Pilot Cloud client says what to add and does not start the mic', () => {
  const v = new Voice({ audioCmd: talking, engine: 'cloud' });
  const errors = [];
  v.on('error', (m, s) => errors.push([s, m]));
  v.start({ mode: 'dictate' });
  assert.equal(v.listening, false);
  assert.deepEqual(errors, [['stt', NO_CLOUD]]);
  assert.equal(NO_CLOUD, 'Add the Pilot Cloud address and device token in Settings, Pilot Cloud.');
});
