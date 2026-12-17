import { availableParallelism } from 'node:os';
import { accelerators } from './accelerator.js';
import { createModels } from './models.js';
import { closeAll } from './process.js';
import { createStt } from './recognizer.js';
import { createTts } from './tts.js';
export { play } from './play.js';

export async function createSpeech({ dir, onProgress } = {}) {
  const store = await createModels(dir, onProgress, accelerators());
  const { default: sherpa } = await import('sherpa-onnx-node');
  const threads = Math.min(8, availableParallelism());
  const tts = createTts(sherpa, store, Math.min(4, threads));
  const stt = createStt(sherpa, store, tts, dir, threads);
  // Start loading installed voices on first listen, before the answer is ready.
  function prepare(model) {
    for (const voice of tts.voices()) {
      if (voice.installed) tts.prepare(voice.id).catch(() => {}); // speak retries and reports failures.
    }
    return stt.prepare(model);
  }
  const models = {
    list: store.list,
    async ensure(id) {
      if (id !== 'auto') return store.ensure(id);
      await store.ensure('vad');
      await Promise.all(tts.voices().map((v) => tts.prepare(v.id)));
      return stt.prepare();
    },
    async remove(id) {
      await store.remove(id);
      tts.forget(id);
      await stt.forget(id);
    },
  };
  return { stt: { create: stt.create, createVad: stt.createVad, prepare, preload: stt.preload, device: stt.device },
    tts: { speak: tts.speak, voices: tts.voices }, models,
    // The app calls this on quit: the speech workers end with it.
    close: closeAll };
}
