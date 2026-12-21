// Early start in agent mode: a complete request goes before the pause ends its part; a changed request replaces it once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Voice, complete, sameRequest } from '../src/voice.js';
import { Agent } from '../src/agent.js';
import { createAgent } from '../src/providers/index.js';

const noAt = (list) => { for (const e of list) assert.equal(typeof e.at, 'number'); return list.map(({ at, from, ...rest }) => rest); };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-early-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// Local speech with a VAD that holds speech for 6 frames (120 ms) after the last loud frame, like Silero's hangover.
function voiceSetup() {
  const recs = [];
  let hang = 0;
  const speech = { stt: {
    async createVad() { return (frame) => { hang = frame[0] !== 0 ? 6 : Math.max(0, hang - 1); return hang > 0; }; },
    create() { const rec = new EventEmitter(); rec.push = () => {}; rec.end = () => { rec.ended = true; }; recs.push(rec); return rec; },
  } };
  const voice = new Voice({ source: 'push', engine: 'local', speech });
  const early = [], finals = [];
  voice.on('early', (e) => early.push(e));
  voice.on('final', (f) => finals.push(f));
  return { voice, recs, early, finals };
}
const loud = (frames) => new Int16Array(320 * frames).fill(4096);
const quiet = (frames) => new Int16Array(320 * frames);

test('complete and sameRequest: a sentence of 2+ words; case and punctuation do not change a request', () => {
  assert.equal(complete('Open the weather.'), true);
  assert.equal(complete('Τι καιρό κάνει;'), true);
  assert.equal(complete('Τι καιρό κάνει\u037e'), true);
  assert.equal(complete('Open the'), false);
  assert.equal(complete('Okay.'), false);
  assert.equal(sameRequest('Open the weather.', 'open the  Weather'), true);
  assert.equal(sameRequest('Open the weather.', 'Open the weather in Chania.'), false);
});

test('voice: two agreeing live texts in one pause go out early once; the final carries the early text', async () => {
  const { voice, recs, early, finals } = voiceSetup();
  voice.start({ mode: 'agent' });
  await tick();
  voice.feed(loud(5));
  const rec = recs[0];
  // While the user speaks, and the first live text of a pause, are not enough.
  rec.emit('partial', { text: 'Open the weather.' });
  voice.feed(quiet(2));
  rec.emit('partial', { text: 'Open the weather.' });
  assert.deepEqual(early, []);
  // Speech again: the pause starts over.
  voice.feed(loud(1));
  voice.feed(quiet(2));
  rec.emit('partial', { text: 'Open the weather in Chania.' });
  assert.deepEqual(early, []);
  rec.emit('partial', { text: 'open the weather in Chania.' });
  rec.emit('partial', { text: 'Open the weather in Chania.' });
  assert.deepEqual(noAt(early), [{ text: 'open the weather in Chania.', tag: { mode: 'agent' } }]);
  // The VAD ends the part; its final says what the early text was.
  voice.feed(quiet(8));
  assert.equal(rec.ended, true);
  rec.emit('final', { text: 'Open the weather in Chania.' });
  assert.equal(typeof finals[0].from, 'number');
  assert.deepEqual(noAt(finals), [{ text: 'Open the weather in Chania.', engine: 'local', tag: { mode: 'agent' }, early: 'open the weather in Chania.' }]);
  // The next part starts without an early text.
  voice.feed(loud(5));
  voice.feed(quiet(8));
  recs[1].emit('final', { text: 'Thanks.' });
  assert.equal(finals[1].early, undefined);
  voice.stop();
});

test('voice: dictation and unfinished sentences never go early', async () => {
  for (const [tag, text] of [[{ mode: 'dictate' }, 'Dear Nikos, see you.'], [{ mode: 'agent' }, 'Open the']]) {
    const { voice, recs, early } = voiceSetup();
    voice.start(tag);
    await tick();
    voice.feed(loud(5));
    voice.feed(quiet(2));
    recs[0].emit('partial', { text });
    recs[0].emit('partial', { text });
    assert.deepEqual(early, [], text);
    voice.stop({ drop: true });
  }
});

// A query whose first turn waits until interrupt(); records every user message it reads.
function heldQuery() {
  const seen = [], calls = [];
  const fn = ({ prompt }) => {
    let release;
    const call = { interrupted: 0 };
    calls.push(call);
    async function* gen() {
      for await (const m of prompt) {
        seen.push(m.message.content);
        yield { type: 'system', subtype: 'init', session_id: 'sess-early-0001' };
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'true' } }] } };
        if (seen.length === 1) {
          await new Promise((r) => { release = r; });
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '[ede_diagnostic] stopped', duration_ms: 5 };
        } else yield { type: 'result', subtype: 'success', is_error: false, result: `Did: ${m.message.content}`, duration_ms: 5 };
      }
    }
    const it = gen();
    it.interrupt = async () => { call.interrupted++; release(); };
    it.close = () => {};
    return it;
  };
  Object.assign(fn, { seen, calls });
  return fn;
}

test('claude replace: one interrupt, the whole request runs, one done (no "Stopped." popup)', async (t) => {
  const query = heldQuery();
  const agent = new Agent({ desk: {}, stateDir: tmp(t), query });
  await agent.loadSdk();
  const dones = [], errors = [];
  agent.on('done', (d) => dones.push(d));
  agent.on('error', (e) => errors.push(e));
  const acting = new Promise((r) => agent.on('state', (s) => s.agent === 'acting' && r()));
  agent.send('Open the weather.');
  await acting;
  agent.replace('Open the weather in Chania.');
  for (let i = 0; i < 100 && !dones.length; i++) await tick(10);
  assert.deepEqual(query.seen, ['Open the weather.', 'Open the weather in Chania.']);
  assert.equal(query.calls[0].interrupted, 1);
  assert.equal(dones.length, 1);
  assert.equal(dones[0].ok, true);
  assert.equal(dones[0].summary, 'Did: Open the weather in Chania.');
  assert.ok(Number.isInteger(dones[0].firstMs) && dones[0].firstMs >= 0);
  assert.deepEqual(errors, []);
  assert.equal(agent.state.agent, 'idle');
  // Bad input changes nothing.
  assert.throws(() => agent.replace(''), /Empty/);
  assert.throws(() => agent.replace('x'.repeat(8001)), /8000/);
  assert.throws(() => agent.replace(42), /Empty/);
  assert.equal(query.seen.length, 2);
  // An idle agent just gets the message.
  agent.replace('And tomorrow.');
  for (let i = 0; i < 100 && dones.length < 2; i++) await tick(10);
  assert.equal(query.calls[0].interrupted, 1);
  assert.equal(dones[1].summary, 'Did: And tomorrow.');
  agent.close();
});

test('codex replace: the early run aborts without a done; the whole request answers', async (t) => {
  const runs = [];
  const thread = () => ({
    runStreamed(input, { signal }) {
      runs.push(input);
      async function* events() {
        yield { type: 'thread.started', thread_id: 'codex-early-0001' };
        if (runs.length === 1) await new Promise((r) => signal.addEventListener('abort', r));
        yield { type: 'item.completed', item: { type: 'agent_message', text: `Did: ${input}`, phase: 'final_answer' } };
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      }
      return { events: events() };
    },
  });
  // The second turn resumes the thread that the first one saved.
  const createClient = () => ({ startThread: thread, resumeThread: thread, close() {} });
  const agent = createAgent({ provider: 'codex', stateDir: tmp(t), desk: {}, config: { cwd: os.tmpdir() }, createClient });
  const dones = [];
  agent.on('done', (d) => dones.push(d));
  agent.send('Open the weather.');
  for (let i = 0; i < 100 && !runs.length; i++) await tick(10);
  agent.replace('Open the weather in Chania.');
  for (let i = 0; i < 200 && !dones.length; i++) await tick(10);
  assert.deepEqual(runs, ['Open the weather.', 'Open the weather in Chania.']);
  assert.deepEqual(dones.map((d) => [d.ok, d.summary]), [[true, 'Did: Open the weather in Chania.']]);
  assert.throws(() => agent.replace(''), /Empty/);
  await agent.close();
});
