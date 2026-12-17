// A fake Pilot Cloud for tests: only the routes and token checks that src/cloud-client.js uses.
//   GET  /v1/health        -> { ok, ready, voices: [{ id, name }] }
//   POST /v1/stt?lang=xx   body audio/pcm (16 kHz mono s16) -> { text, lang }
//   POST /v1/tts           body JSON { text, lang, voice } -> raw s16 PCM, header x-sample-rate
// Each request needs `authorization: Bearer <token>` (also /v1/health when `healthAuth`). A refusal answers JSON { error }.
import http from 'node:http';

const SPOKEN = Int16Array.from({ length: 4800 }, (_, i) => Math.round(Math.sin(i / 10) * 8000));
const MAX_PCM = 60 * 16000 * 2, MAX_TEXT = 600, MAX_JSON = 16 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function read(req, max) {
  const parts = [];
  let size = 0;
  for await (const b of req) {
    size += b.length;
    if (size > max) throw new HttpError(413, 'The request is too large.');
    parts.push(b);
  }
  return Buffer.concat(parts);
}

// delayMs: the wait before each stt answer. token: the one valid device token. stt: { text, lang } of each stt answer. tts: { rate, pcm }. voices: the health list.
// perMinute: requests per minute before 429. hold: true keeps each stt and tts request open (timeout and Stop tests).
export async function startFakeCloud({ token, stt = { text: 'Open the mail', lang: 'en' }, tts = { rate: 24000, pcm: SPOKEN },
  voices = [{ id: 'aria', name: 'Aria' }, { id: 'roger', name: 'Roger' }], perMinute = Infinity, ready = true, healthAuth = false, delayMs = 0 } = {}) {
  const seen = [], times = [], state = { hold: false };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), entry = { method: req.method, path: url.pathname, lang: url.searchParams.get('lang'), auth: req.headers.authorization ?? null, status: 0 };
    seen.push(entry);
    const send = (status, data, headers = {}) => {
      entry.status = status;
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data));
    };
    try {
      const authed = () => {
        const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
        if (!m) throw new HttpError(401, 'Send a device token.');
        if (m[1] !== token) throw new HttpError(401, 'The device token is not valid.');
        const now = Date.now();
        while (times.length && times[0] <= now - 60000) times.shift();
        if (times.length >= perMinute) throw new HttpError(429, 'Too many requests this minute. Wait a moment.');
        times.push(now);
      };
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        if (healthAuth) authed();
        return send(200, { ok: true, ready, voices });
      }
      if (req.method === 'POST' && url.pathname === '/v1/stt') {
        authed();
        if (req.headers['content-type'] !== 'audio/pcm') throw new HttpError(415, 'Send audio/pcm.');
        const body = await read(req, MAX_PCM);
        entry.bytes = body.length;
        if (state.hold) return;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        return send(200, stt);
      }
      if (req.method === 'POST' && url.pathname === '/v1/tts') {
        authed();
        let data;
        try { data = JSON.parse(await read(req, MAX_JSON)); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'Send JSON.'); }
        if (typeof data?.text !== 'string' || !data.text.trim()) throw new HttpError(400, 'There is no text to speak.');
        if (data.text.length > MAX_TEXT) throw new HttpError(400, `The text is longer than ${MAX_TEXT} characters.`);
        entry.body = { text: data.text, lang: data.lang, voice: data.voice };
        if (state.hold) return;
        entry.status = 200;
        res.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': String(tts.rate) });
        return res.end(Buffer.from(tts.pcm.buffer, tts.pcm.byteOffset, tts.pcm.byteLength));
      }
      throw new HttpError(404, 'There is no such route.');
    } catch (e) {
      send(e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : 'The server failed.' });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`, port, token, seen, state, spoken: SPOKEN,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
