import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Voice } from '../src/voice.js';
const noAt = (list) => { for (const e of list) assert.equal(typeof e.at, 'number'); return list.map(({ at, from, ...rest }) => rest); };

function setup(options = {}) {
  const calls = [];
  const speech = { stt: {
    async createVad() { return (frame) => frame[0] !== 0; },
    create(config) {
      const rec = new EventEmitter();
      const samples = [];
      calls.push({ rec, config, samples });
      rec.push = (pcm) => {
        samples.push(...pcm);
        if (samples.length === 320) rec.emit('partial', { text: 'live' });
      };
      rec.end = () => { rec.ended = true; };
      return rec;
    },
  } };
  const voice = new Voice({ source: 'push', audioCmd: null, engine: 'local', speech, lang: 'el', sttModel: 'small',
    cloud: { stt() { assert.fail('Unexpected cloud request'); } }, ...options });
  const errors = [], events = [], finals = [];
  voice.on('error', (message) => errors.push(message));
  voice.on('state', (state) => events.push(state));
  voice.on('final', (f) => finals.push(f));
  return { voice, calls, events, finals, errors };
}

const tone = () => new Int16Array(320 * 5).fill(4096);
const pause = new Int16Array(320);

test('push audio during VAD startup keeps sample offsets, events, part order and tags', async () => {
  const { voice, calls, events, finals, errors } = setup();
  const partials = [], levels = [];
  voice.on('partial', (s) => partials.push(s));
  voice.on('level', (n) => levels.push(n));
  voice.feed(tone());
  voice.start('a');
  const buf = tone();
  voice.feed(buf.subarray(3, 323));
  buf.fill(0);
  await Promise.resolve();
  voice.feed(pause);
  voice.retag('b');
  voice.setLang('en');
  voice.feed(tone());
  voice.stop();
  assert.equal(voice.listening, false);
  assert.deepEqual(calls.map((c) => c.config), [{ lang: 'el', model: 'small' }, { lang: 'en', model: 'small' }]);
  assert.equal(calls[0].samples[0], 4096);
  assert.equal(calls[0].samples.length, 640);
  assert.ok(calls.every((c) => c.rec.ended));
  calls[1].rec.emit('final', { text: 'Hello' });
  assert.equal(finals.length, 0);
  calls[0].rec.emit('partial', { text: 'stale' });
  calls[0].rec.emit('final', { text: 'Καλημέρα' });
  assert.deepEqual(noAt(finals), [{ text: 'Καλημέρα', engine: 'local', tag: 'a' }, { text: 'Hello', engine: 'local', tag: 'b' }]);
  assert.deepEqual(partials, ['live', 'live']);
  assert.ok(levels[0] > 0 && levels[0] < 1);
  assert.ok(events.includes('ready') && events.includes('speech') && events.includes('transcribing'));
  assert.equal(events.at(-1), 'off');
  assert.deepEqual(errors, []);
});

test('push stop drains queued audio, drop cancels and unknown engines never start', async () => {
  assert.throws(() => new Voice({ engine: 'remote' }), /engine/);
  assert.throws(() => new Voice({ source: 'keyboard' }), /source/);
  const { voice, calls, finals, errors } = setup();
  assert.throws(() => voice.feed(new Uint16Array(1)), /Int16Array/);
  voice.start();
  voice.feed(tone());
  voice.stop();
  await Promise.resolve();
  calls[0].rec.emit('error', new Error('Offline'));
  assert.match(errors[0], /Offline/);
  assert.equal(voice.state, 'off');
  voice.start();
  voice.feed(tone());
  voice.feed(pause);
  await Promise.resolve();
  voice.stop({ drop: true });
  calls[1].rec.emit('final', { text: 'late' });
  assert.deepEqual(finals, []);
  assert.equal(voice.state, 'off');
});

test('a detector failure stops local capture without a cloud fallback', async () => {
  const { voice, errors } = setup({ speech: { stt: { create() {}, async createVad() { throw new Error('No model'); } } } });
  voice.start();
  voice.feed(tone());
  await Promise.resolve();
  assert.equal(voice.state, 'off');
  assert.deepEqual(errors, ['No model']);
});

test('cloud push sends a single part to the injected Pilot Cloud client', async () => {
  const { voice, errors } = setup({ engine: 'cloud', cloud: { async stt(pcm, { lang }) {
    assert.ok(pcm instanceof Int16Array);
    assert.equal(lang, 'el');
    return { text: 'Καλημέρα' };
  } } });
  const result = once(voice, 'final');
  voice.start('cloud');
  voice.feed(tone());
  voice.stop();
  assert.deepEqual(noAt(await result), [{ text: 'Καλημέρα', tag: 'cloud', engine: 'cloud' }]);
  assert.deepEqual(errors, []);
});

test('model changes apply to the next part and engine changes close the mic', async () => {
  const { voice, calls } = setup();
  voice.speech.models = { list: () => [{ id: 'small', kind: 'stt' }] };
  voice.start();
  voice.feed(tone());
  await Promise.resolve();
  voice.configure({ model: 'auto' });
  voice.feed(pause);
  voice.feed(tone());
  assert.deepEqual(calls.map((call) => call.config.model), ['small', 'auto']);
  assert.throws(() => voice.configure({ model: '../file' }), /model/);
  assert.throws(() => voice.configure({ engine: 'remote' }), /engine/);
  voice.configure({ engine: 'cloud' });
  assert.equal(voice.listening, false);
});

test('local mode never sends microphone audio to an injected cloud client if speech is absent', () => {
  let requests = 0;
  const cloud = { stt() { requests++; } };
  const voice = new Voice({ engine: 'local', source: 'push', speech: null, cloud });
  const errors = [];
  voice.on('error', (message) => errors.push(message));
  voice.start();
  voice.feed(tone());
  voice.stop();
  assert.equal(voice.listening, false);
  assert.deepEqual(errors, ['Local speech is unavailable.']);
  assert.equal(requests, 0);
});

test('a part that Pilot Cloud refuses goes to local speech, and the next part skips the cloud', async () => {
  let requests = 0;
  const { voice, calls, errors } = setup({ engine: 'cloud', cloud: { async stt() {
    requests++;
    throw Object.assign(new Error('The speech service refused the server key.'), { status: 502 });
  } } });
  const first = once(voice, 'final');
  voice.start('cloud');
  voice.feed(tone());
  voice.stop();
  // Two cloud tries (one retry), then the local recognizer gets the samples.
  while (!calls.length) await new Promise((r) => setTimeout(r, 50));
  assert.equal(requests, 2);
  assert.ok(calls[0].samples.length > 0);
  calls[0].rec.emit('final', { text: 'Άνοιξε το YouTube', lang: 'el' });
  assert.deepEqual(noAt(await first), [{ text: 'Άνοιξε το YouTube', tag: 'cloud', engine: 'local', lang: 'el' }]);
  assert.deepEqual(errors, []);
  const second = once(voice, 'final');
  voice.start('cloud');
  voice.feed(tone());
  voice.stop();
  while (calls.length < 2) await new Promise((r) => setTimeout(r, 20));
  assert.equal(requests, 2);
  calls[1].rec.emit('final', { text: 'Ναι', lang: 'el' });
  assert.equal((await second)[0].engine, 'local');
});
