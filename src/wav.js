// The audio form of every speech model: 16 kHz mono s16le PCM, and a WAV file of it.
export const RATE = 16000;

// PCM in, a WAV with the canonical 44-byte header out.
export function wav(pcm, rate = RATE) {
  const out = Buffer.alloc(44 + pcm.length);
  out.write('RIFF', 0, 'ascii'); out.writeUInt32LE(36 + pcm.length, 4); out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii'); out.writeUInt32LE(pcm.length, 40);
  pcm.copy(out, 44);
  return out;
}
