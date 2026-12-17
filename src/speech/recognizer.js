import { EventEmitter } from 'node:events';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { LANGS, PARAKEET } from '../lang/index.js';
import { RATE } from '../wav.js';
import { decoder, identifier } from './decoder.js';

const INTERVAL = 100, MAX = 25 * RATE;
// Seconds of speech for the language id in auto: 3 s was right where 1.5 s heard Italian as Greek and Dutch as English.
const DETECT = 3;
// Parakeet hears only its own languages; every other language goes to Whisper small on a CPU.
const fits = (id, lang) => id !== 'parakeet' || ['auto', 'mix'].includes(lang) || PARAKEET.has(lang);
// Whisper on a CPU for a language Parakeet does not hear, best first. Never the accelerator: a CPU computer has none
// that works, and a software Vulkan device made the first Turkish final wait 60 s for the helper timeout.
const CPU_WHISPER = ['small', 'base', 'tiny'];
const languages = (text) => /\p{Script=Greek}/u.test(text) ? (/\p{Script=Latin}/u.test(text) ? 'mix' : 'el') : 'en';

export function createStt(sherpa, models, tts, dir, threads, load = decoder, loadLid = identifier) {
  const ids = models.list().filter((m) => m.kind === 'stt').map((m) => m.id);
  const choiceFile = join(dir, 'auto.json');
  const hardware = () => [process.platform, process.arch, cpus()[0]?.model, threads, ...(models.backends || [])].join('/');
  let choice, provisional, last, preview, lid;
  // Installed on disk: the ONNX files for a CPU model, else the files that this computer loads.
  const have = (id, cpu) => (cpu || !models.backends?.length) && models.installedCpu
    ? models.installedCpu(id) : !!models.list().find((m) => m.id === id)?.installed;
  // Listening never starts a model download (QA bug 5): it names the missing model and its size instead.
  const missing = (id) => {
    const m = models.list().find((item) => item.id === id);
    return new Error(`The speech model ${m?.name ?? id}${m?.sizeMb ? ` (${m.sizeMb} MB)` : ''} is not installed. `
      + 'Download it under Speech models, or choose another speech model.');
  };
  // One language id model for every utterance in `auto`, loaded on the first need. Without Whisper base each decode
  // detects the language itself.
  const identify = () => lid ??= (have('base', true) ? loadLid(models, threads) : Promise.reject(missing('base')))
    .catch((error) => { lid = null; throw error; });
  const retire = (slot) => slot?.ready.then((rec) => rec.close(), () => {});

  // Keep just the current final model and the preview model resident.
  // cpu: Whisper on the CPU for a language the chosen model does not hear. download: only the first-run download.
  function engine(id, { background = false, cpu = false, download = false } = {}) {
    const live = id === 'parakeet' || id === 'tiny';
    const slot = live ? preview : last;
    if (slot?.id === id && slot.cpu === cpu) {
      // A foreground request may use fallback even if the overlapping preload could not.
      if (slot.background && !background) return slot.ready.catch(() => engine(id, { cpu, download }));
      return slot.ready;
    }
    if (!download && !have(id, cpu)) return Promise.reject(missing(id));
    retire(slot);
    const backup = !live && ids.includes('parakeet') && (id === 'turbo' || models.installedCpu?.('parakeet'))
      ? () => engine('parakeet') : null;
    const next = { id, cpu, background, ready: load(sherpa, models, id, threads, backup, background, cpu) };
    if (live) preview = next;
    else last = next;
    next.ready.catch(() => {
      if (preview === next) preview = null;
      if (last === next) last = null;
    });
    return next.ready;
  }

  async function cached() {
    try {
      const saved = JSON.parse(await readFile(choiceFile, 'utf8'));
      if (saved?.hardware === hardware() && ids.includes(saved.model)
          && models.list().some((m) => m.id === saved.model && m.installed)) return saved.model;
    } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
  }

  // At startup only read an installed, previously timed model. The microphone retries any failure.
  async function preload({ resident = false } = {}) {
    try {
      const id = await cached();
      if (!id || choice || last || preview || !await models.verify(id)) return;
      if (resident && !choice && !last && !preview) await engine(id, { background: true });
      return id;
    } catch { return; }
  }

  // download: the first-run download may fetch the model that fits this computer to time it. A listen times only
  // installed models; its choice is not saved, so a later download still times the better model.
  async function calibrate(download) {
    const saved = await cached();
    if (saved) return saved;
    const installed = models.list().filter((m) => m.installed).map((m) => m.id);
    const ranked = models.backends?.length ? ['turbo', 'parakeet'] : ['parakeet', 'turbo'];
    ranked.push('medium', 'small', 'base', 'tiny');
    let speech;
    try {
      speech = await tts.speak('Open my calendar and show the next meeting on the main screen.', { rate: 0.9 });
    } catch (error) {
      // Dictation must work offline even if the calibration voice is missing.
      const available = ranked.find((id) => installed.includes(id));
      if (available) return available;
      throw error;
    }
    const { pcm, rate } = speech;
    const clip = Int16Array.from({ length: RATE * 5 }, (_, i) => pcm[Math.floor(i * rate / RATE)] ?? 0);
    const rtf = {};
    // Natural Greek and mixed speech favor turbo on GPUs and Parakeet on CPUs.
    // Avoid downloading other large models just to time them.
    let failure, skipped = false;
    async function time(id) {
      if (!download && !installed.includes(id)) { skipped = true; return; }
      try {
        const rec = await engine(id, { download });
        const start = performance.now();
        await rec.decode(clip, 'en');
        rtf[id] = (performance.now() - start) / 5000;
      } catch (error) { failure = error; }
    }
    // A fast GPU needs only one resident model, including on first run.
    if (models.backends?.length) await time('turbo');
    if (ids.includes('parakeet') && !(models.backends?.length && rtf.turbo <= 220 / 5000)) await time('parakeet');
    // Keep an existing offline installation usable if a first-run download failed.
    if (!Object.keys(rtf).length) {
      for (const id of ids) if (installed.includes(id) && id !== 'parakeet') await time(id);
    }
    if (!models.backends?.length && rtf.parakeet) delete rtf.turbo;
    const model = ranked.find((id) => rtf[id] <= (models.backends?.length && id !== 'parakeet' ? 180 : 390) / 5000)
      || ranked.filter((id) => id in rtf).sort((a, b) => rtf[a] - rtf[b])[0];
    if (!model) throw failure || (installed.some((id) => ids.includes(id)) ? new Error('No speech model could transcribe the test audio.') : missing(ranked[0]));
    provisional = skipped;
    if (skipped) return model;
    const temp = choiceFile + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify({ model, hardware: hardware(), rtf }), { flag: 'wx', mode: 0o600 });
      await rename(temp, choiceFile);
    } finally { await rm(temp, { force: true }); }
    return model;
  }
  function auto(download = false) {
    if (download && provisional) choice = null;
    return choice ??= calibrate(download).catch((err) => { choice = null; throw err; });
  }
  // models.ensure('auto') (the first-run Download button) calls prepare() without a model and may download; a listen
  // passes its model and uses what is installed.
  async function prepare(model, { download = model === undefined } = {}) {
    model ??= 'auto';
    if (model === 'auto') model = await auto(download);
    if (!ids.includes(model)) throw new Error('Invalid recognition options.');
    const rec = await engine(model, { download });
    // Retire the other model on a switch or after calibration, never on a timer.
    if (rec.accelerated && preview?.id !== model) { retire(preview); preview = null; }
    if (model === 'parakeet' || model === 'tiny') { retire(last); last = null; }
    else if (!rec.accelerated && !preview) {
      try { await engine(models.installedCpu?.('parakeet') ? 'parakeet' : 'tiny', { download }); }
      catch { /* An offline device can still use the final model. */ }
    }
    return model;
  }

  async function createVad() {
    const path = await models.ensure('vad');
    const vad = new sherpa.Vad({ sileroVad: { model: join(path, 'silero_vad.onnx'), threshold: 0.45,
      minSpeechDuration: 0.064, minSilenceDuration: 0.096, windowSize: 512, maxSpeechDuration: 25 },
    sampleRate: RATE, numThreads: 1 }, 30);
    return (frame) => {
      vad.acceptWaveform(frame);
      while (!vad.isEmpty()) vad.pop();
      return vad.isDetected();
    };
  }

  function create({ model = 'auto', lang = 'mix' } = {}) {
    if ((model !== 'auto' && !ids.includes(model)) || !LANGS.has(lang)) throw new Error('Invalid recognition options.');
    const rec = new EventEmitter();
    let gpu = !!models.backends?.length && model !== 'parakeet';
    let buffer = new Int16Array(RATE), length = 0, ended = false, decoding = false, lastAt = -Infinity, lastSize = 0;
    let peak = 0, quiet = 0, candidate, predicting = false, offset = 0, prefix = '', greek = 0, opening;
    // auto: the language of this utterance, from its first DETECT seconds. Whisper transcribes in it and never translates.
    // A guess on less audio (a prediction at a short pause) is made again once more audio is in; a guess on DETECT
    // seconds stays until the end. Without a language id model Whisper detects per decode.
    let spoken = lang === 'auto' ? null : lang, detecting, lidSize = 0;
    const language = () => spoken ?? lang;
    const settled = () => lidSize >= Math.min(length, RATE * DETECT);
    function detect() {
      if (lang !== 'auto' || !buffer || (detecting && settled())) return detecting;
      const size = lidSize = Math.min(length, RATE * DETECT), pcm = buffer.slice(0, size), used = identify();
      // Greek script in the partials so far is Greek: the language id heard mixed Greek and English as Finnish (clip mix2).
      detecting = used.then((id) => id.identify(pcm)).then((code) => { if (lidSize === size) spoken = greek && code !== 'el' ? 'el' : code; }, () => {
        // A helper that stopped (crash or timeout) loads again on the next need instead of failing every utterance.
        if (lid !== used) return;
        lid = null;
        retire({ ready: used });
      });
      return detecting;
    }
    // Keep settled words and re-decode the last second from a word boundary.
    function advance({ tokens, timestamps }, lead) {
      if (!timestamps?.length || length - offset < RATE * 1.15) return;
      const at = tokens.findIndex((token, i) => token.startsWith(' ') && timestamps[i] * RATE >= lead + RATE * 0.4);
      if (at <= 0) return;
      const next = Math.round(timestamps[at] * RATE) - lead;
      if (next > length - offset - RATE * 0.4) return;
      prefix += tokens.slice(0, at).join('').replace(/<unk>/g, '').trim() + ' ';
      offset += next;
    }
    async function selected() {
      const id = model === 'auto' ? await auto() : model;
      if (fits(id, language())) return { id, cpu: false };
      return { id: CPU_WHISPER.find((whisper) => have(whisper, true)) ?? CPU_WHISPER[0], cpu: true };
    }
    async function partial() {
      decoding = true;
      lastAt = performance.now();
      lastSize = length;
      try {
        // A complete clip pushed and ended together needs only a final.
        await Promise.resolve();
        if (ended) return;
        const active = await selected();
        const main = await engine(active.id, { cpu: active.cpu });
        gpu = main.accelerated;
        if (length >= RATE * DETECT) void detect();
        const id = gpu || active.id === 'parakeet' || active.id === 'tiny' || !fits(preview?.id, language()) ? active.id : preview?.id ?? active.id;
        const small = id === active.id ? main : await engine(id);
        if (ended) return;
        const before = prefix;
        const window = gpu ? 6 : 1.4;
        const start = id === 'parakeet' ? offset : Math.max(0, length - window * RATE);
        // Whisper often hears a short Greek opening as English. Recheck that guess sooner.
        const recheck = opening === 'en' ? 0.8 : 1.2;
        const hint = gpu && length < RATE * recheck ? opening : greek >= 2 ? 'el' : undefined;
        const text = await small.decode(buffer.slice(start, length), language(), { onTokens: advance, hint });
        if (!ended && text) {
          opening ??= /\p{Script=Greek}/u.test(text) ? 'el' : 'en';
          if (!hint && /\p{Script=Greek}{4}/u.test(text)) greek++;
          rec.emit('partial', { text: before + text });
        }
      } catch (err) {
        if (!ended) rec.emit('error', err);
      } finally { decoding = false; }
    }

    async function final(samples) {
      // A repeated Greek hypothesis saves Whisper a second encoder pass for language detection.
      const hint = greek >= 2 ? 'el' : undefined;
      if (lang === 'auto') {
        // Parakeet needs no language: it decodes while the language id runs, and its text stays when the language fits.
        const id = model === 'auto' ? await auto() : model;
        const early = id === 'parakeet' && fits(id, language()) ? engine(id).then((rec) => rec.decode(samples, lang, { hint })) : null;
        await detect();
        if (early && fits(id, language())) return early;
        early?.catch(() => {});
      }
      const { id, cpu } = await selected();
      return (await engine(id, { cpu })).decode(samples, language(), { hint });
    }

    rec.push = (pcm) => {
      if (ended) throw new Error('Recognition has ended.');
      if (!(pcm instanceof Int16Array)) throw new TypeError('Expected 16 kHz mono Int16Array audio.');
      if (length + pcm.length > MAX) throw new RangeError('Split speech into parts of 25 seconds or less.');
      if (length + pcm.length > buffer.length) {
        const bigger = new Int16Array(Math.min(MAX, Math.max(buffer.length * 2, length + pcm.length)));
        bigger.set(buffer);
        buffer = bigger;
      }
      buffer.set(pcm, length);
      length += pcm.length;
      // Start decoding while Silero confirms the pause. Resumed speech invalidates the prediction.
      let energy = 0;
      for (const x of pcm) energy += x * x;
      if (!pcm.length) return;
      energy /= pcm.length;
      peak = Math.max(energy, peak * 0.96);
      quiet = peak > 0 && energy < Math.min(peak / 100, 160 ** 2) ? quiet + pcm.length : 0;
      if (!quiet) candidate = null;
      const wait = gpu ? 0.02 : 0.06;
      if (quiet >= wait * RATE && pcm.length === RATE / 50 && length > RATE && !candidate && !predicting) {
        if (gpu) { lastAt = performance.now(); lastSize = length; }
        predicting = true;
        candidate = final(buffer.subarray(0, length)).catch(() => null).then((text) => {
          predicting = false;
          // A fast prediction is a useful preview while Silero decides whether the speaker stopped.
          if (gpu && !ended && text) rec.emit('partial', { text });
          return text;
        });
      }
      // Very short fragments often trigger a wrong language and an extra decoding pass.
      if (gpu && !lastSize && ['mix', 'auto'].includes(language()) && length < RATE * 0.48) return;
      // Leave room on the single GPU queue for a final as the speaker trails off.
      let interval = INTERVAL;
      if (gpu && length >= RATE * 1.5) interval = energy < peak / 5 ? 220 : 180;
      if (!decoding && !candidate && !(predicting && gpu) && length - lastSize >= RATE * interval / 1000
          && performance.now() - lastAt >= interval - 10) void partial();
    };
    rec.end = async () => {
      if (ended) return;
      ended = true;
      const start = performance.now();
      try {
        let text = '';
        const pcm = buffer.subarray(0, length);
        if (pcm.some((x) => Math.abs(x) > 32)) text = await candidate ?? await final(pcm);
        buffer = null;
        // mix, el and en name the scripts heard; any other setting names the language (null when auto found none). Greek
        // script is Greek only.
        const heard = ['mix', 'el', 'en'].includes(lang) ? (text ? languages(text) : lang)
          : lang === 'auto' && /\p{Script=Greek}{2}/u.test(text) ? 'el' : spoken;
        rec.emit('final', { text, lang: heard, ms: Math.round(performance.now() - start) });
      } catch (err) { rec.emit('error', err); }
    };
    return rec;
  }
  async function forget(id) {
    if (id === 'base' && lid) { const old = lid; lid = null; (await old.catch(() => null))?.close(); }
    if (last?.id === id) { (await last.ready).close(); last = null; }
    if (preview?.id === id) { (await preview.ready).close(); preview = null; }
    if (ids.includes(id)) {
      choice = null;
      await rm(choiceFile, { force: true });
    }
  }
  async function device(id = 'auto') {
    if (id === 'auto') id = await auto();
    if (!ids.includes(id)) throw new Error('Invalid recognition options.');
    return (await engine(id)).device;
  }
  return { create, createVad, prepare, preload, forget, device };
}
