// Client of Pilot Cloud (a speech server at the cloudUrl setting, SPEC.md first section): speech to text and text to
// speech for `speechEngine: cloud`.
// The device token goes in each request; errors are plain sentences for the feed and carry the HTTP status.
import { LANGS } from './lang/index.js';

const RATE = 16000;
// The server refuses a part under 0.1 s or over 60 s.
const MIN_PCM = RATE * 2 / 10, MAX_PCM = 60 * RATE * 2;
// The 29 languages of the server's multilingual voice (Filipino is tl). Dictation languages come from src/lang/index.js.
const TTS_LANGS = new Set('en ja zh de hi fr ko pt it es id nl tr tl pl sv bg ro ar cs el fi hr ms sk da ta uk ru'.split(' '));
// The language the server heard: an ISO 639-1 code, kept only when it is a dictation language.
const heard = (lang) => typeof lang === 'string' && lang !== 'auto' && lang !== 'mix' && LANGS.has(lang) ? lang : null;
const TIMEOUT_MS = 20000;

export class CloudError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

// Little-endian s16 bytes of a part: Buffer as is, Int16Array without a copy (every target OS is little-endian).
const bytes = (pcm) => Buffer.isBuffer(pcm) ? pcm
  : pcm instanceof Int16Array ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  : (() => { throw new CloudError('Send the audio as a Buffer or an Int16Array.'); })();

export function createCloud({ url, token, timeoutMs = TIMEOUT_MS } = {}) {
  let base;
  try { base = new URL(url); } catch { throw new CloudError('The Pilot Cloud address is not a valid URL.'); }
  // Plain http only to this computer (a local test server); everything else needs TLS.
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) throw new CloudError('The Pilot Cloud address must use https.');
  if (typeof token !== 'string' || !/^\S{1,200}$/.test(token)) throw new CloudError('Pilot Cloud needs a device token.');
  const root = base.origin;

  // One request. Resolves the response when its status is 200; everything else rejects with a CloudError. A caller's
  // `signal` (Stop, or a new word while the reply speaks) aborts as an AbortError.
  async function call(path, init, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetch(root + path, { ...init, headers: { authorization: 'Bearer ' + token, ...init.headers }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new CloudError(timeout.aborted ? 'Pilot Cloud did not answer in time.' : 'Pilot Cloud is not reachable. Check the internet connection.');
    }
    if (res.ok) return res;
    const data = await res.json().catch(() => null);
    if (res.status === 401) throw new CloudError('The Pilot Cloud device token is not valid.', 401);
    throw new CloudError(typeof data?.error === 'string' ? data.error.slice(0, 200) : `Pilot Cloud failed (HTTP ${res.status}).`, res.status);
  }

  // Final text of one part: 16 kHz mono s16 PCM in, { text, lang } out (lang an ISO 639-1 code, or null when unknown).
  async function stt(pcm, lang = 'mix', { signal } = {}) {
    if (!LANGS.has(lang)) throw new CloudError('Unknown dictation language.');
    const body = bytes(pcm);
    if (body.length < MIN_PCM) return { text: '', lang: null };
    if (body.length > MAX_PCM) throw new CloudError('The part is longer than 60 seconds.');
    const res = await call('/v1/stt?lang=' + lang, { method: 'POST', headers: { 'content-type': 'audio/pcm' }, body }, signal);
    const data = await res.json().catch(() => null);
    if (typeof data?.text !== 'string') throw new CloudError('Pilot Cloud sent no text.');
    return { text: data.text, lang: heard(data.lang) };
  }

  // Speech of one answer: { pcm: Int16Array, rate } (mono s16), the same shape as the local tts.speak.
  async function tts(text, { lang, voice = 'auto', signal } = {}) {
    if (!TTS_LANGS.has(lang)) throw new CloudError('Pilot Cloud has no voice for this language.');
    if (typeof text !== 'string' || !text.trim()) throw new CloudError('There is no text to speak.');
    const res = await call('/v1/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, lang, voice }) }, signal);
    const rate = Number(res.headers.get('x-sample-rate'));
    let audio;
    try { audio = await res.arrayBuffer(); } catch (e) {
      if (signal?.aborted) throw e;
      throw new CloudError(e.name === 'TimeoutError' ? 'Pilot Cloud did not answer in time.' : 'The Pilot Cloud speech stopped before its end.');
    }
    if (!Number.isInteger(rate) || rate <= 0 || audio.byteLength % 2) throw new CloudError('Pilot Cloud sent audio in an unknown form.');
    return { pcm: new Int16Array(audio), rate };
  }

  // Whether the server has its speech key, and its voices ([{ id, name }]). Network trouble rejects.
  async function health({ signal } = {}) {
    const res = await call('/v1/health', { method: 'GET', headers: {} }, signal);
    const data = await res.json().catch(() => null);
    return { ready: data?.ready === true, voices: Array.isArray(data?.voices) ? data.voices.filter((v) => typeof v?.id === 'string' && typeof v?.name === 'string') : [] };
  }

  return { stt, tts, health };
}
