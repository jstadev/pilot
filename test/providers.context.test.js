// A big session starts new when the next request is no quick follow-up (src/providers/common.js BIG_CONTEXT).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent as Claude } from '../src/providers/claude.js';
import { Agent as Codex } from '../src/providers/codex.js';
import { BIG_CONTEXT, FOLLOW_UP_MS } from '../src/providers/common.js';

await new Claude({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-ctx-')) }).loadSdk();

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-ctx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const next = (em, ev) => new Promise((r) => em.once(ev, r));
const binaries = { find: () => '/bin/true', ensure: async () => '/bin/true' };

// A claude stream: each model call starts with message_start and its usage, like the CLI with includePartialMessages.
function fakeQuery(session, calls = [12000, 31000]) {
  const runs = [];
  const fn = ({ prompt, options }) => {
    runs.push(options);
    async function* gen() {
      for await (const m of prompt) {
        yield { type: 'system', subtype: 'init', session_id: session };
        for (const n of calls) {
          yield { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 3, cache_read_input_tokens: n - 1003, cache_creation_input_tokens: 1000 } } } };
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: `Did: ${m.message.content}`, duration_ms: 5 };
      }
    }
    const it = gen();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  fn.runs = runs;
  return fn;
}

async function turn(agent, text) {
  const done = next(agent, 'done');
  agent.send(text);
  const d = await done;
  agent.close();
  return d;
}

test('Claude keeps the input tokens of the last model call and starts new after a big session goes idle', async (t) => {
  const stateDir = directory(t);
  const file = path.join(stateDir, 'session.json');
  await turn(new Claude({ stateDir, binaries, query: fakeQuery('sess-big-0001') }), 'read the whole page');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.context, 31000, 'the last call counts, not the sum of the turn');
  assert.ok(saved.context > BIG_CONTEXT);
  // A follow-up inside the cache window keeps the big session; the same request after it starts a new one.
  for (const [idle, resume] of [[60 * 1000, 'sess-big-0001'], [FOLLOW_UP_MS + 60 * 1000, undefined]]) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, last: Date.now() - idle }));
    const query = fakeQuery('sess-new-0002', [4000]);
    const d = await turn(new Claude({ stateDir, binaries, query }), 'and tomorrow?');
    assert.equal(d.ok, true);
    assert.equal(query.runs[0].resume, resume, `idle ${idle} ms`);
  }
  // The new session is small: the next request after the same pause resumes it.
  const small = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(small.id, 'sess-new-0002');
  assert.equal(small.context, 4000);
  fs.writeFileSync(file, JSON.stringify({ ...small, last: Date.now() - FOLLOW_UP_MS - 60 * 1000 }));
  const query = fakeQuery('sess-new-0002', [5000]);
  await turn(new Claude({ stateDir, binaries, query }), 'next');
  assert.equal(query.runs[0].resume, 'sess-new-0002');
});

test('a bad or missing token count keeps the session (no reset on bad data)', (t) => {
  const stateDir = directory(t);
  const agent = new Claude({ stateDir, binaries, query: fakeQuery('x') });
  for (const bad of [-1, 1.5, '90000', NaN, Infinity, null, undefined, { valueOf: () => 90000 }]) {
    agent.save('sess-bad-0003');
    agent.touch(bad);
    assert.equal(agent.saved.context, null, String(bad));
    agent.saved = { ...agent.saved, last: Date.now() - FOLLOW_UP_MS - 1000 };
    assert.equal(agent.freshen(), false, String(bad));
    assert.equal(agent.session, 'sess-bad-0003');
  }
  // A count in the session file that is no whole number does not count.
  fs.writeFileSync(path.join(stateDir, 'session.json'), JSON.stringify({ id: 'sess-str-0005', last: Date.now() - FOLLOW_UP_MS - 1000, context: '90000' }));
  const text = new Claude({ stateDir, binaries, query: fakeQuery('x') });
  assert.equal(text.freshen(), false);
  assert.equal(text.session, 'sess-str-0005');
  // A session file written by an older Pilot has no count: it resumes as before.
  fs.writeFileSync(path.join(stateDir, 'session.json'), JSON.stringify({ id: 'sess-old-0004', at: Date.now() - FOLLOW_UP_MS - 1000 }));
  const old = new Claude({ stateDir, binaries, query: fakeQuery('x') });
  assert.equal(old.freshen(), false);
  assert.equal(old.session, 'sess-old-0004');
});

test('ChatGPT keeps the input tokens of its last model call and starts a new thread after a big one goes idle', async (t) => {
  const stateDir = directory(t);
  const file = path.join(stateDir, 'codex-session.json');
  const threads = [];
  const createClient = () => ({
    startThread: (opts) => { threads.push(null); return thread(); },
    resumeThread: (id) => { threads.push(id); return thread(); },
  });
  const thread = () => ({ runStreamed: () => ({ events: (async function* () {
    yield { type: 'thread.started', thread_id: 'codex-thread-big1' };
    yield { type: 'item.completed', item: { type: 'agent_message', text: 'Done.', phase: 'final_answer' } };
    yield { type: 'turn.completed', usage: { input_tokens: 70000, cached_input_tokens: 60000, output_tokens: 9 }, context: 42000 };
  })() }) });
  const run = async () => {
    const agent = new Codex({ stateDir, binaries, createClient });
    const done = next(agent, 'done');
    agent.send('read it');
    await done;
    await agent.close();
  };
  await run();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.context, 42000);
  fs.writeFileSync(file, JSON.stringify({ ...saved, last: Date.now() - FOLLOW_UP_MS - 1000 }));
  await run();
  assert.deepEqual(threads, [null, null]);
});
