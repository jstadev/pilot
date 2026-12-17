import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpeech } from '../src/speech/index.js';
import { createStt } from '../src/speech/recognizer.js';
import { decoder } from '../src/speech/decoder.js';

// Real models and real recordings: the sherpa-onnx Parakeet test recordings (de, en, es, fr) and the natural Greek clips.
const dir = process.env.PILOT_SPEECH_MODELS;
const clip = (file) => {
  const b = readFileSync(join(dir, file));
  return new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length - (b.length - 44) % 2));
};
const ready = dir && ['parakeet/test_wavs/de.wav', 'clips/el2.wav', 'base', 'small'].every((f) => existsSync(join(dir, f)));

async function hear(stt, options, pcm) {
  const rec = stt.create(options);
  const final = once(rec, 'final');
  rec.push(pcm);
  void rec.end();
  return (await final)[0];
}

test('auto finds the language of each utterance, keeps it and never translates; Parakeet gives way to Whisper', {
  skip: !ready && 'set PILOT_SPEECH_MODELS to a model directory with parakeet, base, small and the clips', timeout: 240000,
}, async () => {
  const { stt } = await createSpeech({ dir });
  const words = { de: /\b(die|der|und|ist|ein|nicht|was|dein|du)\b/i, es: /\b(el|la|de|que|y|en|por|tu)\b/i, fr: /\b(le|la|de|et|les|est|vous|pour|que)\b/i, en: /\b(the|and|of|to|is|you|what)\b/i };
  for (const model of ['parakeet', 'small']) {
    for (const lang of ['de', 'es', 'fr', 'en']) {
      const r = await hear(stt, { lang: 'auto', model }, clip(`parakeet/test_wavs/${lang}.wav`));
      assert.equal(r.lang, lang, `${model} ${lang}: ${r.text}`);
      assert.match(r.text, words[lang], `${model} ${lang} is transcribed in its own language: ${r.text}`);
    }
    const greek = await hear(stt, { lang: 'auto', model }, clip('clips/el2.wav'));
    assert.equal(greek.lang, 'el');
    assert.match(greek.text, /\p{Script=Greek}{4}/u, greek.text);
  }
  // A language Parakeet does not know goes to Whisper small: Japanese on German speech gives Japanese script, never
  // German words from Parakeet.
  const ja = await hear(stt, { lang: 'ja', model: 'parakeet' }, clip('parakeet/test_wavs/de.wav'));
  assert.equal(ja.lang, 'ja');
  assert.doesNotMatch(ja.text, words.de, ja.text);
  // A fixed language names itself; silence gives no text and keeps a real null in auto.
  assert.equal((await hear(stt, { lang: 'de', model: 'parakeet' }, clip('parakeet/test_wavs/de.wav'))).lang, 'de');
  assert.deepEqual(await hear(stt, { lang: 'auto', model: 'parakeet' }, new Int16Array(16000)).then(({ text, lang }) => ({ text, lang })), { text: '', lang: null });
});

// A computer with a graphics backend, Whisper base installed, turbo and Parakeet not: the QA bug 5 setup.
function setup(ensured, loaded) {
  const models = {
    backends: ['vulkan'],
    list: () => [
      { id: 'turbo', kind: 'stt', name: 'Whisper turbo', sizeMb: 575, installed: false },
      { id: 'parakeet', kind: 'stt', name: 'Parakeet', sizeMb: 640, installed: false },
      { id: 'small', kind: 'stt', name: 'Whisper small', sizeMb: 191, installed: false },
      { id: 'base', kind: 'stt', name: 'Whisper base', sizeMb: 60, installed: true },
    ],
    installedCpu: (id) => id === 'base',
    ensure: async (id) => { ensured.push(id); return '/nonexistent'; },
  };
  const tts = { speak: async () => ({ pcm: new Int16Array(16000), rate: 16000 }) };
  return (dir) => createStt(null, models, tts, dir, 2, async (_, store, id, threads, backup, background, cpu) => {
    loaded.push([id, cpu]);
    await store.ensure(id);
    return { device: 'cpu', accelerated: false, decode: async () => 'ok', close() {} };
  });
}

test('a listen uses the installed model and never downloads; the first-run download still times turbo', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lang-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ensured = [], loaded = [];
  const make = setup(ensured, loaded);
  const stt = make(dir);
  assert.equal(await stt.prepare('auto'), 'base');
  assert.deepEqual(ensured, ['base']);
  // The listen choice is not saved: the download below still times the model that fits this computer.
  assert.equal(existsSync(join(dir, 'auto.json')), false);
  await assert.rejects(stt.prepare('turbo'), /Whisper turbo \(575 MB\) is not installed/);
  const rec = stt.create({ model: 'turbo', lang: 'en' });
  const error = once(rec, 'error');
  rec.push(new Int16Array(16000).fill(1000));
  void rec.end();
  assert.match((await error)[0].message, /Whisper turbo \(575 MB\) is not installed/);
  assert.deepEqual(ensured, ['base']);
  await stt.prepare();
  assert.ok(ensured.includes('turbo'), 'the first-run download fetches turbo to time it');
});

test('a language Parakeet does not hear goes to the installed Whisper on the CPU, never the accelerator', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-lang-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ensured = [], loaded = [];
  const stt = setup(ensured, loaded)(dir);
  // Parakeet is not installed here: the listen names it instead of a download.
  await assert.rejects(stt.prepare('parakeet'), /Parakeet \(640 MB\) is not installed/);
  const rec = stt.create({ model: 'parakeet', lang: 'tr' });
  const final = once(rec, 'final');
  rec.push(new Int16Array(16000).fill(1000));
  void rec.end();
  assert.equal((await final)[0].text, 'ok');
  assert.deepEqual(loaded, [['base', true]]);
  assert.deepEqual(ensured, ['base']);
  assert.throws(() => stt.create({ model: 'parakeet', lang: 'xx' }), /Invalid recognition options/);
});

test('decoder with cpuOnly loads ONNX weights and skips the graphics backend', async () => {
  const asked = [];
  const models = { backends: ['vulkan'], ensure: async (id, gpu) => { asked.push([id, gpu]); return '/nonexistent'; } };
  const sherpa = { OfflineRecognizer: { createAsync: async () => ({}) } };
  const rec = await decoder(sherpa, models, 'small', 2, null, false, true);
  assert.equal(rec.accelerated, false);
  assert.deepEqual(asked, [['small', false]]);
});
