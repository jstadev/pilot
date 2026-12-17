// Audio thread: microphone samples -> 16 kHz mono Int16 frames for the main process.
import { framer } from './lib.js';

class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = framer(sampleRate);
  }
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (samples) for (const f of this.frames.push(samples)) this.port.postMessage(f.buffer, [f.buffer]);
    return true;
  }
}
registerProcessor('pilot-mic', Mic);
