import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { accelerators, hardwareGpu } from '../src/speech/accelerator.js';
import { decoder, provider } from '../src/speech/decoder.js';
import { helper } from '../src/speech/process.js';
import { createStt } from '../src/speech/recognizer.js';
import { greekEndings, mixedText, phantom } from '../src/speech/transcript.js';

test('available hardware and bundled modules limit acceleration', () => {
  const yes = () => true;
  const missing = () => { throw new Error('missing'); };
  assert.deepEqual(accelerators('linux', 'x64', yes, yes), ['cuda', 'vulkan']);
  assert.deepEqual(accelerators('linux', 'x64', (path) => path === '/dev/dri', yes, () => true), ['vulkan']);
  assert.deepEqual(accelerators('linux', 'x64', () => false, yes), []);
  assert.deepEqual(accelerators('win32', 'x64', yes, missing), []);
  assert.deepEqual(accelerators('darwin', 'arm64', yes, yes), []);
  assert.deepEqual(['win32', 'darwin', 'linux'].map(provider), ['directml', 'coreml', 'cpu']);
});

test('missing accelerator falls back to local recognition without redownloading weights', async () => {
  const backends = ['unavailable'];
  const fallback = () => Promise.resolve({ device: 'cpu', decode: () => 'Καλημέρα' });
  const models = { backends, ensure: () => 'unused', installedCpu: () => false };
  const engine = await decoder(null, models, 'turbo', 2, fallback);
  assert.equal(engine.device, 'cpu');
  assert.equal(await engine.decode(new Int16Array(1600)), 'Καλημέρα');
  assert.deepEqual(backends, []);
});

test('standalone phonemizer handles both languages, then rejects work after shutdown', async (t) => {
  const child = helper(new URL('../src/speech/phonemes.js', import.meta.url));
  t.after(child.close);
  const [el, en] = await Promise.all([child.call({ text: 'Καλημέρα', lang: 'el' }), child.call({ text: 'Hello', lang: 'en' })]);
  assert.match(el, /a/);
  assert.match(en, /h/);
  child.close();
  await assert.rejects(child.call({ text: 'Hello', lang: 'en' }), /helper/);
});

test('Greek correction keeps Greek prose, file names and English identifiers intact', () => {
  assert.equal(greekEndings('όλε τι σελίδε εντό και εκτό'), 'όλες τις σελίδες εντός και εκτός');
  assert.equal(greekEndings('Τι έκανε ο Νίκος σήμερα;'), 'Τι έκανε ο Νίκος σήμερα;');
  assert.equal(mixedText('Δες το βίντεο.'), 'Δες το βίντεο.');
  assert.equal(mixedText('Το λινκ στο Teams είναι /βίντεο/1 και item_λινκ.'), 'Το link στο Teams είναι /βίντεο/1 και item_λινκ.');
});

function setup() {
  const sizes = [];
  const sherpa = { OfflineRecognizer: { createAsync: () => ({
    createStream() {
      return {
        acceptWaveform({ samples }) { this.size = samples.length; },
        setOption() {},
      };
    },
    async decodeAsync(stream) {
      sizes.push(stream.size);
      return { text: 'text ' + stream.size };
    },
  }) } };
  const models = { list: () => [{ id: 'tiny', kind: 'stt', installed: true }], ensure: () => '.' };
  const stt = createStt(sherpa, models, null, '.', 1);
  const rec = stt.create({ model: 'tiny' });
  return { rec, sizes };
}

const tone = new Int16Array(16000).fill(4000);
const frame = new Int16Array(320);
test('a pause starts one speculative decode, and the endpoint commits it exactly once', async () => {
  const { rec, sizes } = setup();
  const finals = [];
  rec.on('final', (event) => finals.push(event.text));
  const partial = once(rec, 'partial');
  rec.push(tone);
  await partial;
  for (let i = 0; i < 6; i++) rec.push(frame);
  await setImmediate();
  assert.deepEqual(sizes, [16000, 16960]);
  assert.deepEqual(finals, []);
  await rec.end();
  await rec.end();
  assert.deepEqual(finals, ['text 16960']);
  assert.equal(sizes.length, 2);
});

test('speech after a short pause invalidates a prediction and retains all samples', async () => {
  const { rec } = setup();
  const result = once(rec, 'final');
  rec.push(tone);
  for (let i = 0; i < 3; i++) rec.push(frame);
  rec.push(tone);
  await rec.end();
  assert.equal((await result)[0].text, 'text 32960');
});

async function accelerated(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-gpu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const loads = [], sizes = [], checks = [];
  const models = {
    backends: ['vulkan'],
    list: () => ['turbo', 'parakeet', 'tiny'].map((id) => ({ id, kind: 'stt', installed: true })),
    installedCpu: (id) => id === 'parakeet',
    verify: async (id) => { checks.push(id); return true; },
  };
  const tts = { speak: () => ({ pcm: tone, rate: 16000 }) };
  const load = async (_, store, id) => {
    loads.push(id);
    return {
      device: 'Vulkan0', accelerated: true, close() {},
      async decode(pcm) { sizes.push(pcm.length); return 'words ' + pcm.length; },
    };
  };
  const create = () => createStt(null, models, tts, dir, 4, load);
  return { create, loads, sizes, checks, models, dir };
}

test('GPU calibration, cached auto, partial and final use only the selected model', async (t) => {
  const { create, loads, sizes } = await accelerated(t);
  const first = create();
  assert.equal(await first.prepare(), 'turbo');
  assert.deepEqual(sizes, [80000]);
  const stt = create();
  assert.equal(await stt.prepare(), 'turbo');
  const rec = stt.create();
  const partial = once(rec, 'partial'), final = once(rec, 'final');
  rec.push(tone);
  assert.equal((await partial)[0].text, 'words 16000');
  rec.push(frame);
  await rec.end();
  assert.equal((await final)[0].text, 'words 16320');
  assert.deepEqual(loads, ['turbo', 'turbo']);
  assert.deepEqual(sizes, [80000, 16000, 16320]);
});

test('a resumed GPU prediction becomes a preview and never replaces the full final', async (t) => {
  const { create, sizes } = await accelerated(t);
  const stt = create();
  await stt.prepare('turbo');
  const rec = stt.create({ model: 'turbo' });
  const first = once(rec, 'partial');
  rec.push(tone);
  await first;
  const next = once(rec, 'partial'), final = once(rec, 'final');
  rec.push(frame);
  rec.push(tone);
  assert.equal((await next)[0].text, 'words 16320');
  await rec.end();
  assert.equal((await final)[0].text, 'words 32320');
  assert.deepEqual(sizes, [16000, 16320, 32320]);
});

test('startup checks only a saved, installed model and reuses a resident decoder on first listen', async (t) => {
  const { create, loads, checks, dir, models } = await accelerated(t);
  const stt = create();
  assert.equal(await stt.preload(), undefined);
  await writeFile(join(dir, 'auto.json'), '{');
  assert.equal(await stt.preload({ resident: true }), undefined);
  assert.deepEqual(loads, []);
  assert.deepEqual(checks, []);
  await create().prepare();
  loads.length = 0;
  assert.equal(await stt.preload(), 'turbo');
  assert.deepEqual(checks, ['turbo']);
  assert.deepEqual(loads, []);
  assert.equal(await stt.preload({ resident: true }), 'turbo');
  assert.equal(await stt.prepare(), 'turbo');
  assert.deepEqual(loads, ['turbo']);
  models.verify = async () => false;
  assert.equal(await create().preload({ resident: true }), undefined);
  assert.deepEqual(loads, ['turbo']);
});

test('first listen wins when it overlaps startup verification', async (t) => {
  const { create, loads, models } = await accelerated(t);
  await create().prepare();
  loads.length = 0;
  const started = Promise.withResolvers(), verified = Promise.withResolvers();
  models.verify = () => { started.resolve(); return verified.promise; };
  const stt = create();
  const pending = stt.preload({ resident: true });
  await started.promise;
  assert.equal(await stt.prepare(), 'turbo');
  verified.resolve(true);
  await pending;
  assert.deepEqual(loads, ['turbo']);
});

test('switching from Parakeet to the GPU retires the CPU model and leaves Turbo resident', async (t) => {
  const { dir, models } = await accelerated(t);
  const loaded = [], closed = [];
  const stt = createStt(null, models, null, dir, 4, async (_, store, id) => {
    loaded.push(id);
    return { accelerated: id === 'turbo', close: () => closed.push(id) };
  });
  await stt.prepare('parakeet');
  await stt.prepare('turbo');
  await stt.prepare('turbo');
  assert.deepEqual(loaded, ['parakeet', 'turbo']);
  assert.deepEqual(closed, ['parakeet']);
});

test('failed background acceleration leaves fallback and retry to the microphone', async () => {
  const models = { backends: ['unavailable'], ensure: () => 'unused' };
  let loads = 0;
  const fallback = async () => { loads++; return { device: 'cpu', decode: () => 'words' }; };
  await assert.rejects(decoder(null, models, 'turbo', 2, fallback, true), /unavailable/);
  assert.deepEqual(models.backends, ['unavailable']);
  assert.equal(loads, 0);
  const rec = await decoder(null, models, 'turbo', 2, fallback);
  assert.equal(await rec.decode(tone), 'words');
  assert.equal(loads, 1);
});

test('listening during a failed resident preload retries once with foreground fallback enabled', async (t) => {
  const { dir, models, create } = await accelerated(t);
  await create().prepare();
  const started = Promise.withResolvers(), loading = Promise.withResolvers();
  const attempts = [];
  const stt = createStt(null, models, null, dir, 4, async (_, store, id, threads, fallback, background) => {
    attempts.push(background);
    if (!background) return { accelerated: true };
    started.resolve();
    return loading.promise;
  });
  const pending = stt.preload({ resident: true });
  await started.promise;
  const listen = stt.prepare('turbo');
  loading.reject(new Error('Driver unavailable'));
  assert.equal(await pending, undefined);
  assert.equal(await listen, 'turbo');
  assert.deepEqual(attempts, [true, false]);
});

// A software Vulkan device (llvmpipe, lavapipe, SwiftShader) makes a model load wait about 60 s: only a render node of a
// hardware GPU allows Vulkan, else the CPU decodes.
test('accelerators: Vulkan only with a hardware GPU render node', () => {
  const yes = () => true;
  const sysfs = (nodes) => ({ list: () => Object.keys(nodes), read: (f) => { const v = nodes[f.split('/')[4]].vendor; if (!v) throw new Error('ENOENT'); return `${v}\n`; },
    link: (f) => { const d = nodes[f.split('/')[4]].driver; if (!d) throw new Error('ENOENT'); return `../../../bus/pci/drivers/${d}`; } });
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x8086', driver: 'i915' } })), true);
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x10de', driver: 'nvidia' } })), true);
  assert.equal(hardwareGpu(sysfs({ renderD128: { driver: 'v3d' } })), true, 'an ARM GPU has no PCI vendor');
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x1af4', driver: 'virtio-pci' } })), false, 'virtio: llvmpipe');
  assert.equal(hardwareGpu(sysfs({ renderD128: { driver: 'vgem' } })), false);
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x15ad', driver: 'vmwgfx' } })), false);
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x8086' } })), false, 'no driver bound');
  assert.equal(hardwareGpu(sysfs({ card0: { vendor: '0x1002', driver: 'amdgpu' } })), false, 'no render node');
  assert.equal(hardwareGpu(sysfs({ renderD128: { vendor: '0x1af4', driver: 'virtio-pci' }, renderD129: { vendor: '0x1002', driver: 'amdgpu' } })), true);
  assert.equal(hardwareGpu({ list: () => { throw new Error('ENOENT'); } }), false);
  assert.deepEqual(accelerators('linux', 'x64', (p) => p === '/dev/dri', yes, () => false), []);
  assert.deepEqual(accelerators('linux', 'x64', (p) => p === '/dev/dri', yes, () => true), ['vulkan']);
  assert.deepEqual(accelerators('linux', 'x64', yes, yes, () => false), ['cuda', 'vulkan'], 'NVIDIA has its own Vulkan driver');
  assert.deepEqual(accelerators('win32', 'x64', yes, yes, () => false), ['cuda', 'vulkan']);
});

test('Whisper subtitle credits never reach the text; real speech stays', () => {
  assert.equal(phantom('Υπότιτλοι AUTHORWAVE'), '');
  assert.equal(phantom('υποτιτλοι authorwave.'), '');
  assert.equal(phantom('Καλημέρα. Υπότιτλοι AUTHORWAVE'), 'Καλημέρα.');
  assert.equal(phantom('Subtitles by the Amara.org community'), '');
  assert.equal(phantom('Thanks for watching!'), '');
  assert.equal(phantom('Thanks for watching the kids today'), 'Thanks for watching the kids today');
  assert.equal(phantom('Οι υπότιτλοι είναι μικροί'), 'Οι υπότιτλοι είναι μικροί');
});

test('subtitle credits in brackets or with "από" go too', () => {
  assert.equal(phantom('(Υπότιτλοι AUTHORWAVE)'), '');
  assert.equal(phantom('Υπότιτλοι από AUTHORWAVE'), '');
  assert.equal(phantom('Ευχαριστώ πολύ για την παρακολούθηση.'), '');
  assert.equal(phantom('Γεια (Υπότιτλοι AUTHORWAVE)'), 'Γεια');
});
