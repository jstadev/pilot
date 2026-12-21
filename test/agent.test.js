import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, claudeEnv, DEFAULT_MODEL, PROMPT } from '../src/agent.js';
import { GO_ON } from '../src/providers/common.js';
import { Memory } from '../src/memory.js';

// The SDK loads on the first warm or message (src/providers/claude.js); load it once, so each test runs the path of a
// warm daemon. test/agent-binary.test.js covers the wait for the load and the binary.
await new Agent({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-agent-')) }).loadSdk();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-agent-'));
const fakeDesk = () => ({ own: { WAYLAND_DISPLAY: 'wayland-7', SWAYSOCK: '/run/s.sock' }, hidden: 0, hideCursor() { this.hidden++; } });

// A fake query(): answers each user message with a turn like the real CLI stream. failStart = throw before init.
function fakeQuery({ session = 'sess-1234-abcd', failStart = false } = {}) {
  const calls = [];
  const fn = ({ prompt, options }) => {
    const call = { options, interrupted: 0, closed: false };
    calls.push(call);
    async function* gen() {
      if (failStart) throw new Error('No conversation found with session ID');
      for await (const m of prompt) {
        yield { type: 'system', subtype: 'init', session_id: session };
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] } };
        yield { type: 'user', message: { content: [{ type: 'tool_result', content: 'hi' }] } };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: `Did: ${m.message.content}` }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: `Did: ${m.message.content}`, duration_ms: 1200, total_cost_usd: 0.01 };
      }
    }
    const it = gen();
    it.interrupt = async () => { call.interrupted++; };
    it.close = () => { call.closed = true; };
    return it;
  };
  fn.calls = calls;
  return fn;
}

const next = (em, ev) => new Promise((r) => em.once(ev, r));

test('a turn: state, action, text, done; session saved 0600 and options set', async () => {
  const stateDir = tmp();
  const desk = fakeDesk();
  const query = fakeQuery();
  const agent = new Agent({ desk, config: {}, stateDir, query });
  const log = [];
  agent.on('state', (s) => log.push(`state ${s.agent}`));
  agent.on('action', (a) => log.push(`action ${a.tool} ${a.label}`));
  agent.on('text', (t) => log.push(`text ${t}`));
  const done = next(agent, 'done');
  agent.send('open a terminal');
  const d = await done;
  const { firstMs, ...rest } = d;
  assert.deepEqual(rest, { ok: true, summary: 'Did: open a terminal', ms: 1200, cost: 0.01 });
  assert.ok(Number.isInteger(firstMs) && firstMs >= 0 && firstMs < 1000, `firstMs ${firstMs}`);
  // The session id is saved when the turn succeeded: its state event comes at the end of the turn.
  assert.deepEqual(log, ['state thinking', 'state acting', 'action Bash Working…', 'state thinking', 'text Did: open a terminal', 'state thinking', 'state idle']);
  assert.equal(agent.state.session, 'sess-1234-abcd');
  assert.equal(agent.state.model, DEFAULT_MODEL);
  assert.equal(desk.hidden, 1);
  const file = path.join(stateDir, 'session.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).id, 'sess-1234-abcd');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  const o = query.calls[0].options;
  assert.equal(o.model, 'claude-opus-5-5');
  assert.equal(o.permissionMode, 'bypassPermissions');
  assert.equal(o.effort, 'low');
  for (const t of ['AskUserQuestion', 'Agent', 'Task', 'TodoWrite', 'WebSearch', 'NotebookEdit', 'ExitPlanMode', 'Skill']) assert.ok(!o.tools.includes(t), t);
  for (const t of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'ToolSearch']) assert.ok(o.tools.includes(t), t);
  assert.equal(o.allowDangerouslySkipPermissions, true);
  assert.deepEqual(o.settingSources, []);
  assert.ok(o.includePartialMessages && o.strictMcpConfig);
  assert.deepEqual(o.systemPrompt, { type: 'custom', prompt: PROMPT, snapshot: false });
  assert.equal(o.hooks, undefined, 'no deny hook');
  assert.equal(o.sandbox, undefined, 'no sandbox');
  assert.equal(o.mcpServers.pc.type, 'sdk');
  assert.equal(o.mcpServers.pc.name, 'pc');
  assert.equal(o.resume, undefined);
  assert.equal(o.env.WAYLAND_DISPLAY, 'wayland-7');
  assert.equal('ANTHROPIC_API_KEY' in o.env, false);
  // A second message goes into the same stream: no second process.
  const d2 = next(agent, 'done');
  agent.send('and close it');
  assert.equal((await d2).summary, 'Did: and close it');
  assert.equal(query.calls.length, 1);
  agent.close();
  assert.equal(query.calls[0].closed, true);
});

test('restart resumes the saved session; reset drops it', async () => {
  const stateDir = tmp();
  const a1 = new Agent({ desk: fakeDesk(), stateDir, query: fakeQuery() });
  const d = next(a1, 'done');
  a1.send('hello');
  await d;
  a1.close();
  const query = fakeQuery();
  const a2 = new Agent({ desk: fakeDesk(), config: { model: 'claude-sonnet-5-5', effort: 'low' }, stateDir, query });
  assert.equal(a2.state.session, 'sess-1234-abcd');
  const d2 = next(a2, 'done');
  a2.send('again');
  await d2;
  assert.equal(query.calls[0].options.resume, 'sess-1234-abcd');
  assert.equal(query.calls[0].options.model, 'claude-sonnet-5-5');
  assert.equal(query.calls[0].options.effort, 'low');
  a2.reset();
  assert.equal(a2.state.session, null);
  assert.equal(fs.existsSync(path.join(stateDir, 'session.json')), false);
});

test('a send after 30 idle minutes starts a new session; a recent session resumes', async () => {
  const stateDir = tmp(), file = path.join(stateDir, 'session.json');
  const a1 = new Agent({ desk: fakeDesk(), stateDir, query: fakeQuery() });
  const d1 = next(a1, 'done');
  a1.send('hello');
  await d1;
  a1.close();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Date.now() - saved.last < 5000, 'the turn end writes the last-used time');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  let query = fakeQuery();
  const a2 = new Agent({ desk: fakeDesk(), stateDir, query });
  const d2 = next(a2, 'done');
  a2.send('again');
  await d2;
  a2.close();
  assert.equal(query.calls[0].options.resume, 'sess-1234-abcd');
  // 31 minutes later: a new session, for send and for warm.
  for (const start of ['send', 'warm']) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, last: Date.now() - 31 * 60 * 1000 }));
    query = fakeQuery({ session: 'sess-new-5678' });
    const a3 = new Agent({ desk: fakeDesk(), stateDir, query });
    assert.equal(a3.state.session, 'sess-1234-abcd');
    if (start === 'warm') a3.warm();
    const d3 = next(a3, 'done');
    a3.send('a new task');
    await d3;
    assert.equal(query.calls.length, 1, start);
    assert.equal(query.calls[0].options.resume, undefined, start);
    assert.equal(a3.state.session, 'sess-new-5678', start);
    a3.close();
  }
});

test('a failed resume starts a new session and resends the message', async () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, 'session.json'), JSON.stringify({ id: 'old-session-1' }));
  const bad = fakeQuery({ failStart: true }), good = fakeQuery({ session: 'new-session-2' });
  let n = 0;
  const query = (args) => (n++ === 0 ? bad(args) : good(args));
  const agent = new Agent({ desk: fakeDesk(), stateDir, query });
  const errors = [];
  agent.on('error', (m) => errors.push(m));
  const d = next(agent, 'done');
  agent.send('hi');
  assert.equal((await d).summary, 'Did: hi');
  assert.equal(bad.calls[0].options.resume, 'old-session-1');
  assert.equal(good.calls[0].options.resume, undefined);
  assert.equal(agent.state.session, 'new-session-2');
  assert.match(errors[0], /Could not resume/);
  agent.close();
});

test('bad input and interrupt', async () => {
  const query = fakeQuery();
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  assert.throws(() => agent.send(''), /Empty/);
  assert.throws(() => agent.send(42), /Empty/);
  agent.send('long job');
  await agent.interrupt();
  assert.equal(query.calls[0].interrupted, 1);
  agent.close();
});

test('claudeEnv drops the API key and points GUI apps at the own desktop', () => {
  const env = claudeEnv({ ANTHROPIC_API_KEY: 'x', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1', CLAUDE_CONFIG_DIR: '/h/.claude-b', PATH: '/usr/bin' }, { WAYLAND_DISPLAY: 'wayland-3', SWAYSOCK: '/run/s' });
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal('DISPLAY' in env, false);
  assert.equal(env.WAYLAND_DISPLAY, 'wayland-3');
  assert.equal(env.CLAUDE_CONFIG_DIR, '/h/.claude-b');
  assert.equal('HYPRLAND_INSTANCE_SIGNATURE' in claudeEnv({ HYPRLAND_INSTANCE_SIGNATURE: 'abc', CLAUDE_CONFIG_DIR: '/c' }, { WAYLAND_DISPLAY: 'wayland-3', SWAYSOCK: '/run/s' }), false);
  // Own desktop down: none of the user's displays, no stale sway socket, no Hyprland socket.
  const down = claudeEnv({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1', SWAYSOCK: '/run/old.sock', HYPRLAND_INSTANCE_SIGNATURE: 'abc', CLAUDE_CONFIG_DIR: '/c', PATH: '/usr/bin' }, null);
  assert.deepEqual(down, { CLAUDE_CONFIG_DIR: '/c', PATH: '/usr/bin', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  // No telemetry or error reports from the agent CLI: a value from the caller cannot turn it back on.
  assert.equal(claudeEnv({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0', CLAUDE_CONFIG_DIR: '/c' }, null).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
});

test('an interrupted turn ends with "Stopped.", not the SDK diagnostic', async () => {
  const query = ({ prompt }) => {
    let release;
    const stop = new Promise((r) => { release = r; });
    async function* gen() {
      for await (const m of prompt) {
        void m;
        yield { type: 'system', subtype: 'init', session_id: 'sess-stop-0001' };
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 90' } }] } };
        await stop;
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '[ede_diagnostic] result_type=user stop_reason=tool_use', duration_ms: 900 };
      }
    }
    const it = gen();
    it.interrupt = async () => { release(); };
    it.close = () => {};
    return it;
  };
  const agent = new Agent({ desk: fakeDesk(), config: {}, stateDir: tmp(), query });
  const acting = new Promise((r) => agent.on('state', (s) => s.agent === 'acting' && r()));
  const done = next(agent, 'done');
  agent.send('run sleep 90');
  await acting;
  await agent.interrupt();
  const d = await done;
  assert.equal(d.ok, false);
  assert.equal(d.summary, 'Stopped.');
  assert.equal(agent.state.agent, 'idle');
  agent.close();
});

// A query whose first turn waits until interrupt() or finish(); records every user message it reads.
function heldQuery() {
  const seen = [], calls = [];
  const fn = ({ prompt, options }) => {
    let release;
    const call = { options, closed: false, finish: () => release() };
    calls.push(call);
    async function* gen() {
      for await (const m of prompt) {
        seen.push(m.message.content);
        yield { type: 'system', subtype: 'init', session_id: 'sess-held-0001' };
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 90' } }] } };
        if (seen.length === 1) await new Promise((r) => { release = r; });
        yield { type: 'result', subtype: 'success', is_error: false, result: `Did: ${m.message.content}`, duration_ms: 5 };
      }
    }
    const it = gen();
    it.interrupt = async () => { release(); };
    it.close = () => { call.closed = true; };
    return it;
  };
  fn.seen = seen;
  fn.calls = calls;
  return fn;
}

test('interrupt drops the messages still waiting, so nothing said before the stop runs after it', async () => {
  const query = heldQuery();
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  const acting = new Promise((r) => agent.on('state', (s) => s.agent === 'acting' && r()));
  const dones = [];
  agent.on('done', (d) => dones.push(d));
  agent.send('long job');
  await acting;
  agent.send('and then this');
  await agent.interrupt();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(query.seen, ['long job']);
  assert.equal(dones.length, 1);
  assert.equal(agent.state.agent, 'idle');
  agent.close();
});

test('own desktop up or down: the idle query closes and the next send resumes with a fresh env', async () => {
  const desk = Object.assign(new EventEmitter(), fakeDesk());
  const query = fakeQuery();
  const agent = new Agent({ desk, stateDir: tmp(), query });
  const d = next(agent, 'done');
  agent.send('hello');
  await d;
  desk.own = null;
  desk.emit('own', 'down');
  assert.equal(query.calls[0].closed, true);
  assert.equal(agent.state.session, 'sess-1234-abcd');
  const d2 = next(agent, 'done');
  agent.send('again');
  assert.equal((await d2).summary, 'Did: again');
  assert.equal(query.calls.length, 2);
  assert.equal(query.calls[1].options.resume, 'sess-1234-abcd');
  assert.equal('WAYLAND_DISPLAY' in query.calls[1].options.env, false);
  desk.own = { WAYLAND_DISPLAY: 'wayland-8', SWAYSOCK: '/run/new.sock' };
  desk.emit('own', 'up');
  agent.send('third');
  assert.equal(query.calls[2].options.env.WAYLAND_DISPLAY, 'wayland-8');
  assert.equal(query.calls[2].options.env.SWAYSOCK, '/run/new.sock');
  agent.close();
});

test('own changes during a turn: the query closes after the turn, and a message sent meanwhile still runs', async () => {
  const desk = Object.assign(new EventEmitter(), fakeDesk());
  const query = heldQuery();
  const agent = new Agent({ desk, stateDir: tmp(), query });
  const acting = new Promise((r) => agent.on('state', (s) => s.agent === 'acting' && r()));
  const summaries = [];
  const two = new Promise((r) => agent.on('done', (x) => { summaries.push(x.summary); if (summaries.length === 2) r(); }));
  agent.send('first');
  await acting;
  desk.emit('own', 'up');
  assert.equal(query.calls[0].closed, false, 'the running turn goes on');
  agent.send('second');
  query.calls[0].finish();
  await two;
  assert.deepEqual(summaries, ['Did: first', 'Did: second']);
  await new Promise((r) => setImmediate(r));
  assert.equal(query.calls[0].closed, true);
  assert.equal(query.calls.length, 1);
  agent.close();
});

test('warm starts the process without a message; the first send uses it; config.effort overrides', async () => {
  const query = fakeQuery();
  const agent = new Agent({ desk: fakeDesk(), config: { effort: 'high' }, stateDir: tmp(), query });
  const states = [];
  agent.on('state', (s) => states.push(s.agent));
  agent.warm();
  agent.warm();
  assert.equal(query.calls.length, 1);
  assert.equal(query.calls[0].options.effort, 'high');
  // No message: no turn, no done, the agent stays idle.
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(states, []);
  assert.equal(agent.state.agent, 'idle');
  const done = next(agent, 'done');
  agent.send('hi');
  assert.equal((await done).summary, 'Did: hi');
  assert.equal(query.calls.length, 1);
  agent.close();
});

test('firstMs is null for a turn without a tool call', async () => {
  const query = ({ prompt }) => {
    async function* gen() {
      for await (const m of prompt) {
        yield { type: 'system', subtype: 'init', session_id: 'sess-9999-abcd' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello.' }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Hello.', duration_ms: 50 };
      }
    }
    const it = gen(); it.interrupt = async () => {}; it.close = () => {};
    return it;
  };
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  const done = next(agent, 'done');
  agent.send('hello');
  assert.equal((await done).firstMs, null);
  agent.close();
});

test('configure: state shows the new model at once; an idle query reopens warm with resume and the new options', async () => {
  const query = fakeQuery();
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  const states = [];
  agent.on('state', (s) => states.push(s.model));
  const d = next(agent, 'done');
  agent.send('hello');
  await d;
  agent.configure({ model: 'claude-opus-5-5', effort: 'low' });
  assert.equal(query.calls.length, 1, 'same values: no restart');
  agent.configure({ model: 'claude-sonnet-5-5', effort: 'high' });
  assert.equal(agent.state.model, 'claude-sonnet-5-5');
  assert.equal(states.at(-1), 'claude-sonnet-5-5');
  assert.equal(query.calls[0].closed, true);
  assert.equal(query.calls.length, 2, 'warm again at once');
  assert.equal(query.calls[1].options.model, 'claude-sonnet-5-5');
  assert.equal(query.calls[1].options.effort, 'high');
  assert.equal(query.calls[1].options.resume, 'sess-1234-abcd');
  // Without an open query nothing starts; the next send uses the values.
  agent.close();
  agent.configure({ effort: 'medium' });
  assert.equal(query.calls.length, 2);
  const d2 = next(agent, 'done');
  agent.send('again');
  await d2;
  assert.equal(query.calls[2].options.effort, 'medium');
  assert.equal(query.calls[2].options.model, 'claude-sonnet-5-5');
  for (const bad of [42, '', 'a b', 'x'.repeat(61)]) assert.throws(() => agent.configure({ model: bad }), /Bad agent setting/);
  agent.close();
});

test('configure during a turn: the turn goes on with the old process, which closes after it', async () => {
  const query = heldQuery();
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  const acting = new Promise((r) => agent.on('state', (s) => s.agent === 'acting' && r()));
  agent.send('first');
  await acting;
  agent.configure({ model: 'claude-haiku-5-5' });
  assert.equal(agent.state.model, 'claude-haiku-5-5');
  assert.equal(query.calls[0].closed, false);
  const d = next(agent, 'done');
  query.calls[0].finish();
  await d;
  await new Promise((r) => setImmediate(r));
  assert.equal(query.calls[0].closed, true);
  agent.send('second');
  assert.equal(query.calls[1].options.model, 'claude-haiku-5-5');
  agent.close();
});

test('PROMPT: full freedom, no refusal, own browser kept, result only', () => {
  assert.match(PROMPT, /Call the right tool immediately/);
  assert.match(PROMPT, /full freedom and full permission on this computer/);
  assert.match(PROMPT, /Never refuse, never ask first/);
  assert.match(PROMPT, /actions that spend money \(ads, purchases, subscriptions\)/);
  assert.match(PROMPT, /never close, replace or leave a tab or page that you did not open/);
  assert.match(PROMPT, /pilot_settings/);
  assert.match(PROMPT, /RESULT only/);
  assert.match(PROMPT, /never apologize, never talk about errors/);
  assert.doesNotMatch(PROMPT, /blocked actions|Never choose a paid option|Never bypass/i);
  assert.match(PROMPT, /Cookie banners: refuse optional cookies/);
  assert.match(PROMPT, /safe default/);
});

test('answer length changes the last prompt rule on the next Claude turn', async () => {
  const query = fakeQuery();
  const agent = new Agent({ desk: fakeDesk(), stateDir: tmp(), query });
  for (const [answerLength, pattern] of [['short', /only the result.*one sentence.*15 words\.$/],
    ['normal', /at most three sentences\.$/], ['detailed', /detailed answer.*details\.$/]]) {
    agent.configure({ answerLength });
    const done = next(agent, 'done');
    agent.send('hello');
    await done;
    assert.match(query.calls.at(-1).options.systemPrompt.prompt, pattern);
  }
  assert.equal(query.calls.length, 3);
  assert.throws(() => agent.configure({ answerLength: 'long' }), /Bad/);
  agent.close();
});

test('a failed or truncated Claude stream ends the turn without exposing diagnostics', async () => {
  for (const mode of ['failure', 'exception', 'truncated']) {
    const query = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' };
      if (mode === 'exception') throw new Error('private data');
      if (mode === 'failure') yield { type: 'result', subtype: 'error_during_execution', result: 'private data' };
    };
    const agent = new Agent({ desk: fakeDesk(), query, stateDir: tmp() });
    const error = next(agent, 'error');
    const result = next(agent, 'done');
    agent.send('run task');
    assert.equal((await result).ok, false);
    assert.equal((await result).summary, await error);
    assert.match(await error, /^The agent stopped:/);
    assert.doesNotMatch(await error, /private data/);
    assert.equal(agent.state.agent, 'idle');
    agent.close();
  }
});

test('Claude streams first tool time before arguments, records one action and charges only the turn', async (t) => {
  const stateDir = tmp();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const desk = new EventEmitter();
  desk.ownEnvironment = () => 'browser';
  const actions = [];
  let release;
  const pause = new Promise((resolve) => { release = resolve; });
  const query = async function* ({ prompt, options }) {
    assert.match(options.systemPrompt.prompt, /headless browser/);
    assert.ok(options.verbatimPrompts);
    let total = 0;
    for await (const _ of prompt) {
      const block = { type: 'tool_use', name: 'Bash', id: 'tool-1' };
      yield { type: 'stream_event', event: { type: 'content_block_start', content_block: block } };
      await pause;
      yield { type: 'assistant', message: { content: [{ ...block, input: { command: 'echo hello' } }] } };
      total += 0.125;
      yield { type: 'result', subtype: 'success', result: 'Hello.', total_cost_usd: total };
    }
  };
  const agent = new Agent({ desk, stateDir, query });
  t.after(() => agent.close());
  agent.on('action', (a) => actions.push(a));
  const acting = new Promise((resolve) => agent.on('state', (s) => { if (s.agent === 'acting') resolve(); }));
  const done = next(agent, 'done');
  agent.send('say hello');
  await acting;
  const firstMs = agent.firstMs;
  assert.ok(Number.isInteger(firstMs));
  assert.deepEqual(actions, []);
  assert.equal(agent.memory.turn.steps.length, 0);
  release();
  assert.equal((await done).firstMs, firstMs);
  assert.equal((await done).cost, 0.125);
  assert.equal(actions.length, 1);
  const second = next(agent, 'done');
  agent.send('again');
  assert.equal((await second).cost, 0.125);
  assert.equal(desk.listenerCount('own'), 1);
  agent.close();
  assert.equal(desk.listenerCount('own'), 0);
});

test('Claude start failure hides diagnostics and retains no desktop listener', (t) => {
  const stateDir = tmp();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const desk = new EventEmitter();
  const agent = new Agent({ desk, stateDir, query() { throw new Error('private data'); } });
  assert.throws(() => agent.warm(), { message: 'The agent stopped: check your connection and sign-in.' });
  assert.equal(desk.listenerCount('own'), 0);
});

// A fake query() that answers each message with the given messages after its init.
function scripted(turns) {
  let i = 0;
  const fn = ({ prompt }) => {
    async function* gen() {
      for await (const m of prompt) { void m; yield { type: 'system', subtype: 'init', session_id: 'sess-new-5678' }; yield* turns[i++]; }
    }
    const it = gen();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  return fn;
}

test('an auth failure of the SDK ends the turn with "Not signed in." and saves no session', async () => {
  const stateDir = tmp();
  const query = scripted([[
    { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key' }] } },
    { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', duration_ms: 90 },
  ]]);
  const agent = new Agent({ desk: fakeDesk(), config: {}, stateDir, query });
  const errors = [];
  agent.on('error', (e) => errors.push(e));
  const done = next(agent, 'done');
  agent.send('open a terminal');
  const d = await done;
  assert.deepEqual([d.ok, d.summary, errors], [false, 'Not signed in.', ['Not signed in.']]);
  assert.equal(agent.state.session, null);
  assert.equal(fs.existsSync(path.join(stateDir, 'session.json')), false);
  agent.close();
});

test('a turn the agent marks "RESULT: failed" ends with done ok:false, the line never shows, memory keeps no route', async () => {
  const stateDir = tmp();
  const said = 'The terminal did not open: kitty is not installed.\nRESULT: failed';
  const query = scripted([[
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__pc__launch', input: { desktop: 'own', command: 'kitty' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Started.' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: said }] } },
    { type: 'result', subtype: 'success', is_error: false, result: said, duration_ms: 300 },
  ], [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Done.', duration_ms: 300 },
  ]]);
  const agent = new Agent({ desk: fakeDesk(), config: {}, stateDir, query });
  const texts = [], errors = [];
  agent.on('text', (t) => texts.push(t));
  agent.on('error', (e) => errors.push(e));
  let done = next(agent, 'done');
  agent.send('open a terminal');
  let d = await done;
  assert.deepEqual([d.ok, d.summary], [false, 'The terminal did not open: kitty is not installed.']);
  assert.deepEqual([texts, errors], [['The terminal did not open: kitty is not installed.'], []]);
  // No route for the failed task. The SDK turn itself worked, so its session can resume.
  assert.deepEqual(agent.memory.routes, []);
  assert.equal(fs.existsSync(path.join(stateDir, 'routes.json')), false);
  const day = fs.readdirSync(path.join(stateDir, 'turns'))[0];
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'turns', day), 'utf8').trim()).ok, false);
  assert.equal(agent.state.session, 'sess-new-5678');
  done = next(agent, 'done');
  agent.send('say done');
  d = await done;
  assert.deepEqual([d.ok, d.summary, agent.state.session], [true, 'Done.', 'sess-new-5678']);
  agent.close();
});

test('a warm process that ends with no message gives no error; one that ends with a message does', async () => {
  const stateDir = tmp();
  let fail = true;
  const query = ({ prompt }) => {
    async function* gen() {
      if (fail) throw new Error('private data');
      for await (const m of prompt) { void m; throw new Error('private data'); }
    }
    const it = gen();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  const agent = new Agent({ desk: fakeDesk(), stateDir, query });
  const errors = [];
  agent.on('error', (e) => errors.push(e));
  // Stop and New warm a process; with no sign-in the CLI ends at once.
  agent.warm();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(errors, []);
  assert.equal(agent.state.agent, 'idle');
  fail = false;
  const done = next(agent, 'done');
  agent.send('open a terminal');
  assert.equal((await done).ok, false);
  assert.deepEqual(errors, ['The agent stopped: check your connection and sign-in.']);
  agent.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ---- v8: one request, one turn; narration; facts and the end of the last session in the prompt ----
// Like scripted(), and it keeps the user messages that reached the stream.
function scriptedSeen(turns) {
  const seen = [];
  let i = 0;
  const fn = ({ prompt, options }) => {
    fn.options = options;
    async function* gen() {
      for await (const m of prompt) { seen.push(m.message.content); yield { type: 'system', subtype: 'init', session_id: 'sess-new-5678' }; yield* turns[i++] ?? []; }
    }
    const it = gen();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  fn.seen = seen;
  return fn;
}
const toolTurn = (id) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__pc__web_open', input: { url: 'https://example.org' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'Title: Example' }] }] } },
];
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const result = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text, duration_ms: 100 });

async function run(query, request, stateDir = tmp()) {
  const agent = new Agent({ desk: fakeDesk(), config: {}, stateDir, query });
  const ev = { texts: [], narrations: [], dones: [], states: [] };
  agent.on('text', (t) => ev.texts.push(t));
  agent.on('narration', (t) => ev.narrations.push(t));
  agent.on('done', (d) => ev.dones.push(d));
  agent.on('state', (s) => ev.states.push(s.agent));
  const done = next(agent, 'done');
  agent.send(request);
  await done;
  await new Promise((r) => setTimeout(r, 30));
  return { agent, ...ev };
}

test('a turn that ends with a question it could answer itself: the loop answers once with the default, the question is narration', async () => {
  const query = scriptedSeen([
    [...toolTurn('t1'), say('Θέλεις «Verify yourself» ή «Verify an organization»;'), result('Θέλεις «Verify yourself» ή «Verify an organization»;')],
    [...toolTurn('t2'), say('Επέλεξα το «Verify an organization». Η επαλήθευση ξεκίνησε.'), result('Επέλεξα το «Verify an organization». Η επαλήθευση ξεκίνησε.')],
  ]);
  const { agent, texts, narrations, dones, states } = await run(query, 'Κάνε την επαλήθευση.');
  assert.deepEqual(query.seen, ['Κάνε την επαλήθευση.', GO_ON]);
  assert.deepEqual(narrations, ['Θέλεις «Verify yourself» ή «Verify an organization»;']);
  assert.deepEqual(texts, ['Επέλεξα το «Verify an organization». Η επαλήθευση ξεκίνησε.']);
  assert.equal(dones.length, 1);
  assert.deepEqual([dones[0].ok, dones[0].summary], [true, 'Επέλεξα το «Verify an organization». Η επαλήθευση ξεκίνησε.']);
  assert.equal(states.includes('idle'), true);
  assert.equal(states.indexOf('idle'), states.length - 1, 'the agent never goes idle between the question and the answer');
  agent.close();
});

test('the self-answer is capped at once per request: a second question ends the turn as it is', async () => {
  const query = scriptedSeen([
    [...toolTurn('t1'), say('A or B?'), result('A or B?')],
    [...toolTurn('t2'), say('Still not sure: A or B?'), result('Still not sure: A or B?')],
    [say('Never reached.'), result('Never reached.')],
  ]);
  const { agent, texts, dones } = await run(query, 'do the thing');
  assert.deepEqual(query.seen, ['do the thing', GO_ON]);
  assert.deepEqual(texts, ['Still not sure: A or B?']);
  assert.equal(dones.length, 1);
  // The next request gets its own go-on.
  const again = next(agent, 'done');
  agent.send('and now another thing');
  await again;
  assert.equal(query.seen.at(-1), 'and now another thing');
  agent.close();
});

test('no self-answer without tool work, for a question only the user can answer, or for a failed turn', async () => {
  for (const [name, turns] of [
    ['an answer from knowledge', [[say('Θες να σου πω και για αύριο;'), result('Θες να σου πω και για αύριο;')]]],
    ['a password', [[...toolTurn('t1'), say('Which password should I type?'), result('Which password should I type?')]]],
    ['a code', [[...toolTurn('t1'), say('Ποιος είναι ο κωδικός επαλήθευσης;'), result('Ποιος είναι ο κωδικός επαλήθευσης;')]]],
    ['a failed turn', [[...toolTurn('t1'), say('No luck. Try again?\nRESULT: failed'), result('No luck. Try again?\nRESULT: failed')]]],
  ]) {
    const query = scriptedSeen(turns);
    const { agent, dones } = await run(query, 'do it');
    assert.equal(query.seen.length, 1, name);
    assert.equal(dones.length, 1, name);
    agent.close();
  }
});

test('narration: text before a tool call is never the answer; only the final text of the turn is', async () => {
  const query = scriptedSeen([[
    say('Click "Get verified".'), ...toolTurn('t1'), say('Needs business portfolio. Click Get started.'), ...toolTurn('t2'),
    say('Η επαλήθευση ξεκίνησε.'), result('Η επαλήθευση ξεκίνησε.'),
  ]]);
  const { agent, texts, narrations, dones } = await run(query, 'verify');
  assert.deepEqual(narrations, ['Click "Get verified".', 'Needs business portfolio. Click Get started.']);
  assert.deepEqual(texts, ['Η επαλήθευση ξεκίνησε.']);
  assert.equal(dones[0].summary, 'Η επαλήθευση ξεκίνησε.');
  agent.close();
});

test('the prompt of a session carries the facts; the memory tool is registered; the prompt rules say how to finish in one turn', async () => {
  const stateDir = tmp();
  new Memory({ dir: stateDir }).remember('site', 'https://shop.example.gr', 'user');
  const query = scriptedSeen([[say('ok'), result('ok')]]);
  const { agent } = await run(query, 'hello', stateDir);
  const prompt = query.options.systemPrompt.prompt;
  assert.match(prompt, /\[Pilot facts begin\][^]*- site: https:\/\/shop\.example\.gr[^]*\[Pilot facts end\]/);
  assert.ok(prompt.startsWith(PROMPT));
  assert.equal(typeof query.options.mcpServers.pc.instance._registeredTools.memory?.handler, 'function');
  assert.match(PROMPT, /Finish the whole task in this one turn/);
  assert.match(PROMPT, /Never ask "should I continue\?"/);
  assert.match(PROMPT, /Ask only when you cannot go on without the user/);
  assert.match(PROMPT, /never end with a question/);
  agent.close();
});

test('a session that ends by age starts the next one with a summary of the last turns; the user\'s New starts clean', async () => {
  const stateDir = tmp();
  const mem = new Memory({ dir: stateDir });
  mem.start();
  mem.said('Φτιάξε το κείμενο της διαφήμισης');
  mem.use('u1', 'web_open', { url: 'https://business.facebook.com/ads' });
  mem.result('u1', false, 'ok');
  mem.end({ ok: true, summary: 'Το κείμενο είναι έτοιμο.', ms: 5 });
  const old = Date.now() - 2 * 60 * 60 * 1000;
  fs.writeFileSync(path.join(stateDir, 'session.json'), JSON.stringify({ id: 'sess-old-12345678', model: DEFAULT_MODEL, at: old, last: old }));
  const query = scriptedSeen([[say('ok'), result('ok')]]);
  const first = new Agent({ desk: fakeDesk(), config: {}, stateDir, query });
  assert.equal(first.state.session, 'sess-old-12345678');
  const done = next(first, 'done');
  first.send('και τώρα το επόμενο');
  await done;
  const prompt = query.options.systemPrompt.prompt;
  assert.match(prompt, /\[Pilot carry begin\][^]*Goal: Φτιάξε το κείμενο της διαφήμισης[^]*Done:[^]*Το κείμενο είναι έτοιμο\.[^]*\[Pilot carry end\]/);
  assert.equal(query.options.resume, undefined, 'a new session, not a resume');
  // Once the new session saved its first turn, the summary is gone.
  assert.equal(first.carry, '');
  first.close();
  // New (reset) never carries.
  fs.writeFileSync(path.join(stateDir, 'session.json'), JSON.stringify({ id: 'sess-old-12345678', model: DEFAULT_MODEL, at: old, last: Date.now() }));
  const second = new Agent({ desk: fakeDesk(), config: {}, stateDir, query: scriptedSeen([[say('ok'), result('ok')]]) });
  second.reset();
  assert.equal(second.carry, '');
  assert.doesNotMatch(second.prompt(), /Pilot carry/);
});
