import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let context, threads, queue = Promise.resolve();

async function load(data) {
  const { backend, filePath } = data;
  if (!['cuda', 'vulkan'].includes(backend)) throw new Error();
  const { WhisperContext } = require(`@fugood/node-whisper-${process.platform}-${process.arch}-${backend}`);
  threads = Math.min(data.threads, 4);
  // useGpu is a request. Only the native backend reports whether the model actually ran on a GPU.
  let device;
  WhisperContext.toggleNativeLog(true, (_, line) => {
    device ||= /using (CUDA\d+|Vulkan\d+) backend/i.exec(line)?.[1];
  });
  context = new WhisperContext({ filePath, useGpu: true, useFlashAttn: true });
  await decode(new Int16Array(16000), 'en');
  return device;
}

async function decode(pcm, lang) {
  const buffer = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
  const { result, language } = await context.transcribeData(buffer, {
    language: lang === 'mix' ? 'auto' : lang === 'jv' ? 'jw' : lang, maxThreads: threads, temperatureInc: 0, bestOf: 1,
  }).promise;
  // Short or mixed phrases can be classified as another language. Never translate them.
  if (lang === 'mix' && language && !['el', 'en'].includes(language)) return decode(pcm, 'el');
  return result.trim();
}

process.on('message', ({ id, data }) => {
  queue = queue.then(async () => {
    try {
      const result = data.backend ? await load(data) : await decode(data.pcm, data.lang);
      process.send({ id, result });
    } catch { process.send({ id, error: 'Local acceleration failed.' }); }
  });
});
process.on('disconnect', () => process.exit(0));
