// Standalone eSpeak NG process. Only text, language and IPA cross this boundary.
import init from '@echogarden/espeak-ng-emscripten';

const module = await init();
const worker = new module.eSpeakNGWorker();
process.on('message', ({ id, data }) => {
  try {
    worker.set_voice(data.lang === 'el' ? 'el' : 'en-us');
    const { ptr } = worker.convert_to_phonemes(data.text, true);
    if (!ptr) throw new Error();
    try {
      const bytes = module.HEAPU8;
      const result = new TextDecoder().decode(bytes.subarray(ptr, bytes.indexOf(0, ptr)));
      process.send({ id, result });
    } finally { module._free(ptr); }
  } catch { process.send({ id, error: 'Cannot pronounce this text.' }); }
});
