import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpeech, play } from '../src/speech/index.js';
import { wav } from '../src/wav.js';
import { Voice } from '../src/voice.js';

test('empty speech, invalid inputs and cancelled playback need no downloads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { stt, tts, models } = await createSpeech({ dir });
  assert.ok(models.list().every((m) => !m.installed));
  // The voice catalog: every Greek Piper voice and seven English ones; one fallback per language for `auto`.
  const voices = tts.voices();
  assert.deepEqual(voices.map((v) => v.lang).join(''), 'elel' + 'en'.repeat(7));
  assert.deepEqual(voices.filter((v) => v.fallback).map((v) => v.id), ['el_GR-rapunzelina-low', 'en_US-ljspeech-medium']);
  for (const v of voices) {
    assert.ok(!v.installed && v.sizeMb > 15 && ['female', 'male'].includes(v.sex) && ['low', 'medium'].includes(v.quality) && /\.onnx$/.test(v.model), v.id);
  }
  // A voice that is not installed and not a fallback is never fetched by speak: the user downloads it first.
  await assert.rejects(tts.speak('Test', { voice: 'en_GB-alan-medium' }), /Download the voice Alan first/);
  await assert.rejects(tts.speak('Test', { voice: { en: 'en_GB-alan-medium' } }), /Download the voice Alan first/);
  await assert.rejects(tts.speak('Test', { volume: 0 }), /volume/);
  await assert.rejects(tts.speak('Test', { volume: '1' }), /volume/);
  assert.throws(() => stt.create({ lang: 'xx' }), /Invalid/);
  assert.throws(() => stt.create({ lang: 'jw' }), /Invalid/);
  assert.throws(() => stt.create({ model: 'vad' }), /Invalid/);
  await assert.rejects(tts.speak(''), /characters/);
  await assert.rejects(tts.speak('Test', { voice: '../voice' }), /Unknown/);
  await assert.rejects(tts.speak('Test', { rate: NaN }), /speed/);
  await assert.rejects(tts.speak('Test', { lang: 'xx' }), /language/);
  await assert.rejects(play(new Float32Array(2), 16000), /Invalid/);
  await assert.rejects(play(new Int16Array(2), 0), /Invalid/);
  await assert.rejects(play(new Int16Array(2), 16000, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(wav(Buffer.alloc(2), 22050).readUInt32LE(24), 22050);
  const rec = stt.create();
  assert.throws(() => rec.push(new Float32Array(5)), /Int16/);
  assert.throws(() => rec.push(new Int16Array(25 * 16000 + 1)), /25 seconds/);
  const results = [];
  rec.on('final', (r) => results.push(r));
  rec.push(new Int16Array(16000));
  await rec.end();
  await rec.end();
  assert.throws(() => rec.push(new Int16Array()), /ended/);
  assert.equal(results.length, 1);
  assert.equal(results[0].text, '');
  assert.ok(models.list().every((m) => !m.installed));
});

const dir = process.env.PILOT_SPEECH_MODELS;
test('real Piper, Silero and Whisper round trip with push audio and live text', {
  skip: !dir && 'set PILOT_SPEECH_MODELS to a prepared model directory', timeout: 60000,
}, async () => {
  const speech = await createSpeech({ dir });
  const { tts, stt } = speech;
  await stt.prepare('base');
  const { pcm, rate } = await tts.speak('Δείξε μου τα μηνύματα που έλαβα σήμερα το πρωί.', { lang: 'el', rate: 0.9 });
  assert.equal(rate, 16000);
  assert.ok(pcm instanceof Int16Array && pcm.length > rate);
  const english = await tts.speak('Hello from Pilot dictation.');
  assert.equal(english.rate, 22050);
  assert.ok(english.pcm.some((x) => x !== 0));
  const voice = new Voice({ source: 'push', speech, lang: 'el', model: 'base' });
  const partial = once(voice, 'partial'), final = once(voice, 'final');
  voice.start('test');
  voice.feed(pcm.subarray(0, rate));
  assert.ok((await partial)[0].length > 0);
  voice.feed(pcm.subarray(rate));
  voice.feed(new Int16Array(rate));
  voice.stop();
  const [result] = await final;
  assert.equal(result.tag, 'test');
  assert.equal(result.engine, 'local');
  assert.match(result.text, /\p{Script=Greek}/u);
  console.log('Piper to Voice', result.text);
  if (speech.models.list().some((m) => m.id === 'parakeet' && m.installed)) {
    await stt.prepare('parakeet');
    const rec = stt.create({ model: 'parakeet' });
    const text = once(rec, 'final');
    rec.push(pcm);
    await rec.end();
    assert.match((await text)[0].text, /\p{Script=Greek}/u);
  }
});

test('auto times a five-second sample once, persists the choice and ignores invalid cache data', async (t) => {
  const { createStt } = await import('../src/speech/recognizer.js');
  const { readFile, writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-auto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'auto.json');
  await writeFile(file, 'null');
  let probes = 0;
  const models = {
    list: () => ['tiny', 'base', 'small', 'turbo', 'medium'].map((id) => ({ id, kind: 'stt', installed: true })),
    ensure: (id) => join(dir, id),
  };
  const sherpa = { OfflineRecognizer: { createAsync: () => ({
    createStream: () => ({
      acceptWaveform({ samples, sampleRate }) { assert.equal(samples.length, sampleRate * 5); },
      setOption() {},
    }),
    async decodeAsync() { return { text: 'Hello' }; },
  }) } };
  const tts = { speak() { probes++; return { pcm: Int16Array.of(10), rate: 16000 }; } };
  const create = () => createStt(sherpa, models, tts, dir, 2);
  const stt = create();
  const [a, b] = await Promise.all([stt.prepare(), stt.prepare()]);
  assert.equal(a, b);
  assert.equal(await create().prepare(), a);
  assert.equal(probes, 1);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.model, a);
  assert.equal(Object.keys(saved.rtf).length, 5);
  await stt.forget(a);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('auto keeps installed dictation available offline without the calibration voice', async (t) => {
  const { createStt } = await import('../src/speech/recognizer.js');
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const models = {
    list: () => [{ id: 'parakeet', kind: 'stt', installed: true }],
    ensure: (id) => { assert.equal(id, 'parakeet'); return dir; },
  };
  const tts = { speak() { throw new Error('Offline'); } };
  const stt = createStt(null, models, tts, dir, 2, async (_, store, id) => {
    await store.ensure(id);
    return { device: 'cpu' };
  });
  assert.equal(await stt.prepare(), 'parakeet');
  await assert.rejects(stt.device('../not-a-model'), /Invalid/);
});

test('toPcm16: full scale stays at the edge, no wrap to the other sign', async () => {
  const { toPcm16 } = await import('../src/voice.js');
  assert.deepEqual([...toPcm16([1, -1, 1.5, -1.5, 0, 0.5])], [32767, -32768, 32767, -32768, 0, 16384]);
});
