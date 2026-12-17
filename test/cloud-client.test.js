import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CloudError, createCloud } from '../src/cloud-client.js';
import { startFakeCloud } from './fixtures/fake-cloud.mjs';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const SPOKEN = Int16Array.from({ length: 4800 }, (_, i) => Math.round(Math.sin(i / 10) * 8000));
const TOKEN = 'pc_' + 'A1b2C3d4E5'.repeat(4) + 'xyz';

test('round trip through a Pilot Cloud server: health, stt and tts', async () => {
  const s = await startFakeCloud({ token: TOKEN });
  try {
    const cloud = createCloud({ url: s.url, token: TOKEN });
    const h = await cloud.health();
    assert.equal(h.ready, true);
    assert.ok(h.voices.length > 0 && h.voices.every((v) => v.id && v.name));

    assert.deepEqual(await cloud.stt(SPOKEN, 'en'), { text: 'Open the mail', lang: 'en' });
    // The audio goes as raw PCM, the token in the Authorization header only, the language in the query.
    const stt = s.seen.find((r) => r.path === '/v1/stt');
    assert.deepEqual([stt.lang, stt.auth, stt.bytes], ['en', 'Bearer ' + TOKEN, SPOKEN.byteLength]);

    const said = await cloud.tts('Your mail is open.', { lang: 'en' });
    assert.equal(said.rate, 24000);
    assert.ok(said.pcm instanceof Int16Array);
    assert.deepEqual(said.pcm, s.spoken);
    assert.deepEqual(s.seen.at(-1).body, { text: 'Your mail is open.', lang: 'en', voice: 'auto' });

    assert.deepEqual(await cloud.stt(SPOKEN, 'auto'), { text: 'Open the mail', lang: 'en' });
    assert.equal(s.seen.at(-1).lang, 'auto');
    assert.equal((await cloud.tts('Ihre Post ist offen.', { lang: 'de' })).rate, 24000);
  } finally { await s.close(); }
});

test('the language the server heard is kept only when it is a dictation language', async () => {
  for (const [lang, want] of [['de', 'de'], ['mix', null], ['auto', null], ['xx', null], [5, null]]) {
    const s = await startFakeCloud({ token: TOKEN, stt: { text: 'Hallo', lang } });
    try { assert.deepEqual(await createCloud({ url: s.url, token: TOKEN }).stt(SPOKEN, 'auto'), { text: 'Hallo', lang: want }, String(lang)); }
    finally { await s.close(); }
  }
});

test('client errors: bad token, offline, timeout, Stop, server refusals', async () => {
  const s = await startFakeCloud({ token: TOKEN });
  try {
    await assert.rejects(createCloud({ url: s.url, token: 'pc_other' }).stt(SPOKEN),
      (e) => e instanceof CloudError && e.status === 401 && e.message === 'The Pilot Cloud device token is not valid.');
    // The server's own sentence comes through.
    await assert.rejects(createCloud({ url: s.url, token: TOKEN }).tts('x'.repeat(601), { lang: 'en' }),
      { status: 400, message: 'The text is longer than 600 characters.' });

    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r));
    await assert.rejects(createCloud({ url: `http://127.0.0.1:${port}`, token: TOKEN }).stt(SPOKEN),
      { message: 'Pilot Cloud is not reachable. Check the internet connection.' });

    s.state.hold = true;
    await assert.rejects(createCloud({ url: s.url, token: TOKEN, timeoutMs: 300 }).tts('Hello', { lang: 'en' }),
      { message: 'Pilot Cloud did not answer in time.' });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(createCloud({ url: s.url, token: TOKEN }).tts('Hello', { lang: 'en', signal: stop.signal }), { name: 'AbortError' });
  } finally { await s.close(); }
});

test('client checks its input before any request', async () => {
  assert.throws(() => createCloud({ url: 'not a url', token: 't' }), { message: 'The Pilot Cloud address is not a valid URL.' });
  assert.throws(() => createCloud({ url: 'http://cloud.example.com', token: 't' }), { message: 'The Pilot Cloud address must use https.' });
  assert.throws(() => createCloud({ url: 'https://cloud.example.com', token: '' }), { message: 'Pilot Cloud needs a device token.' });
  assert.throws(() => createCloud({ url: 'https://cloud.example.com', token: 'a b' }), CloudError);
  // An unreachable address: each case below must fail or return before it tries the network.
  const cloud = createCloud({ url: 'http://127.0.0.1:9', token: 'pc_x' });
  assert.deepEqual(await cloud.stt(new Int16Array(100)), { text: '', lang: null });
  await assert.rejects(cloud.stt(new Int16Array(16000 * 61)), { message: 'The part is longer than 60 seconds.' });
  for (const lang of ['xx', 'EN', 'jw', 1, null]) await assert.rejects(cloud.stt(new Int16Array(16000), lang), { message: 'Unknown dictation language.' });
  await assert.rejects(cloud.stt([1, 2, 3]), { message: 'Send the audio as a Buffer or an Int16Array.' });
  for (const lang of ['mix', 'auto', 'sw', undefined]) await assert.rejects(cloud.tts('Hi', { lang }), { message: 'Pilot Cloud has no voice for this language.' });
  await assert.rejects(cloud.tts('  ', { lang: 'en' }), { message: 'There is no text to speak.' });
});
