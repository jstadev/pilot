import { join } from 'node:path';
import { LANGUAGES } from '../lang/index.js';
import { RATE } from '../wav.js';
import { helper } from './process.js';
import { accelerate } from './accelerator.js';
import { greekEndings, mixedText, phantom } from './transcript.js';

// Whisper names Javanese jw; Pilot uses the ISO 639-1 code jv.
export const whisperLang = (lang) => lang === 'jv' ? 'jw' : lang;
const pilotLang = (lang) => {
  const code = String(lang ?? '').replace(/[^a-z]/g, '');
  return code === 'jw' ? 'jv' : Object.hasOwn(LANGUAGES, code) ? code : null;
};

export function provider(os) {
  return os === 'win32' ? 'directml' : os === 'darwin' ? 'coreml' : 'cpu';
}

async function onnx(sherpa, models, id, threads) {
  const dir = await models.ensure(id, false);
  const parakeet = id === 'parakeet';
  const file = (name) => join(dir, (parakeet ? '' : id + '-') + name);
  const encoder = file('encoder.int8.onnx'), decoder = file('decoder.int8.onnx');
  const config = parakeet
    ? { transducer: { encoder, decoder, joiner: file('joiner.int8.onnx') }, modelType: 'nemo_transducer' }
    : { whisper: { encoder, decoder, task: 'transcribe', tailPaddings: id === 'tiny' ? 1000 : id === 'small' ? 300 : 500 } };
  const modelConfig = (provider) => ({
    ...config, tokens: file('tokens.txt'), provider, numThreads: Math.min(threads, parakeet ? 4 : 6),
  });
  const create = (device) => sherpa.OfflineRecognizer.createAsync({ modelConfig: modelConfig(device) });
  // glibc reads its allocation settings before Node starts. Scope them to the model process.
  const isolated = parakeet && process.platform === 'linux' && !process.env.MALLOC_MMAP_THRESHOLD_;
  let child;
  async function connect() {
    if (!child?.connected) {
      const next = child = helper(new URL('./parakeet.js', import.meta.url));
      next.ready = next.call({ modelConfig: modelConfig('cpu') }).catch((error) => {
        next.close();
        throw error;
      });
    }
    await child.ready;
    return child;
  }
  let device = provider(process.platform);
  let rec;
  async function fallback(error) {
    if (device === 'cpu') throw error;
    device = 'cpu';
    return create(device);
  }
  if (isolated) await connect();
  else {
    try { rec = await create(device); } catch (error) { rec = await fallback(error); }
  }

  async function recognize(pcm, lang, onTokens) {
    // Give the transducer some left context before the first phoneme.
    const lead = parakeet ? 0.24 * RATE : 0;
    const samples = new Float32Array(pcm.length + lead);
    for (let i = 0; i < pcm.length; i++) samples[lead + i] = pcm[i] / 32768;
    const result = isolated ? await (await connect()).call({ samples }) : await local(samples, lang);
    if (parakeet) onTokens?.(result, lead);
    return parakeet ? greekEndings(result.text.trim()) : result.text.trim();
  }
  async function local(samples, lang) {
    const stream = rec.createStream();
    stream.acceptWaveform({ samples, sampleRate: RATE });
    if (!parakeet) {
      // auto: Whisper detects the language and transcribes in it, never translates (task transcribe).
      if (lang === 'mix') stream.setOption('language_candidates', 'el,en');
      else if (lang !== 'auto') stream.setOption('language', whisperLang(lang));
      stream.setOption('max_tokens_per_second', '12');
    }
    return rec.decodeAsync(stream);
  }
  return {
    close() { child?.close(); },
    // The Sherpa binding can fall back internally and does not expose the active provider.
    get device() { return device === 'cpu' ? device : device + '/cpu'; },
    async decode(pcm, lang, onTokens) {
      try { return await recognize(pcm, lang, onTokens); }
      catch (error) { rec = await fallback(error); return recognize(pcm, lang, onTokens); }
    },
  };
}

// The language of an utterance for `auto`: Whisper base language id (recognizer.js sets the length of audio). tiny was
// wrong on Greek, small was slower for the same answers.
export async function identifier(models, threads) {
  const dir = await models.ensure('base', false);
  const child = helper(new URL('./parakeet.js', import.meta.url));
  try {
    await child.call({ whisper: { encoder: join(dir, 'base-encoder.int8.onnx'), decoder: join(dir, 'base-decoder.int8.onnx') },
      numThreads: Math.min(threads, 4) });
  } catch (error) {
    child.close();
    throw error;
  }
  return {
    close: child.close,
    // Int16 PCM in; an ISO 639-1 code of LANGUAGES out, or null for a language Pilot does not list.
    async identify(pcm) {
      const samples = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
      return pilotLang(await child.call({ identify: samples }));
    },
  };
}

// cpuOnly: ONNX on the CPU only, for the Whisper that takes a language the chosen model does not hear.
export async function decoder(sherpa, models, id, threads, fallback, background, cpuOnly = false) {
  let engine;
  async function cpu() {
    // When the driver stops working offline, load the bilingual model on demand.
    if (fallback && !models.installedCpu?.(id)) {
      const backup = await fallback();
      return { device: backup.device, decode: (pcm, lang, onTokens) => backup.decode(pcm, lang, { onTokens }) };
    }
    return onnx(sherpa, models, id, threads);
  }
  if (models.backends?.length && id !== 'parakeet' && !cpuOnly) {
    try { engine = await accelerate(await models.ensure(id), models.backends, threads); }
    catch { /* An offline installation may only have ONNX weights. */ }
    if (!engine) {
      if (background) throw new Error('Local acceleration is unavailable.');
      models.backends.length = 0;
      engine = await cpu();
    }
  }
  engine ??= await onnx(sherpa, models, id, threads);
  let pending = 0, retired = false, recovering;
  return {
    get device() { return engine.device; },
    get accelerated() { return !!engine.accelerated; },
    close() {
      retired = true;
      if (!pending) engine.close?.();
    },
    async decode(pcm, lang = 'mix', { onTokens, hint } = {}) {
      pending++;
      try {
        let text;
        const current = engine;
        try { text = await current.decode(pcm, lang === 'mix' && hint ? hint : lang, onTokens); }
        catch (error) {
          if (!current.accelerated) throw error;
          // A preview and a final can both see the same driver failure.
          if (!recovering) {
            current.close();
            models.backends.length = 0;
            recovering = cpu().catch((err) => { recovering = null; throw err; });
          }
          engine = await recovering;
          text = await engine.decode(pcm, lang, onTokens);
        }
        text = phantom(text);
        return lang === 'mix' ? mixedText(text) : text;
      } finally {
        if (!--pending && retired) engine.close?.();
      }
    },
  };
}
