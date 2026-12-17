import sherpa from 'sherpa-onnx-node';
import { RATE } from '../wav.js';

// The model process of Parakeet and of the Whisper language id. Both native calls run here: the language id call is
// synchronous and would block the daemon.
let recognizer, identifier;
process.on('message', async ({ id, data }) => {
  try {
    if (data.modelConfig) {
      recognizer = await sherpa.OfflineRecognizer.createAsync(data);
      return process.send({ id, result: true });
    }
    if (data.whisper) {
      identifier = new sherpa.SpokenLanguageIdentification(data);
      return process.send({ id, result: true });
    }
    if (data.identify) {
      const stream = identifier.createStream();
      stream.acceptWaveform({ samples: data.identify, sampleRate: RATE });
      return process.send({ id, result: identifier.compute(stream) });
    }
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: data.samples, sampleRate: RATE });
    const result = await recognizer.decodeAsync(stream);
    process.send({ id, result });
  } catch { process.send({ id, error: 'Local speech recognition failed.' }); }
});
process.on('disconnect', () => process.exit(0));
