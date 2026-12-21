import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgent } from '../src/providers/index.js';
import { GO_ON, outcome, promptFor } from '../src/providers/common.js';

// The folders go at the end of the file: an agent closes after its test's own hooks and can still write in its folder.
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-providers-'));
  made.push(dir);
  return dir;
}

const next = (agent, ev) => new Promise((resolve) => agent.once(ev, resolve));
const start = { type: 'thread.started', thread_id: 'codex-thread-123' };
const answer = (text) => ({ type: 'item.completed', item: { type: 'agent_message', text, phase: 'final_answer' } });
const end = { type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 7, cached_input_tokens: 9, cache_write_input_tokens: 3 } };
const call = { type: 'mcp_tool_call', id: 'tool-1', server: 'pc', tool: 'web_open', arguments: { url: 'https://example.org/', desktop: 'user' } };

function fakeClient(stream) {
  const calls = [];
  const create = (client) => {
    const thread = (id, opts) => ({
      runStreamed(input, { signal }) {
        const run = { client, id, opts, input, signal };
        calls.push(run);
        return { events: stream(run) };
      },
    });
    return { startThread: (opts) => thread(null, opts), resumeThread: thread };
  };
  create.calls = calls;
  return create;
}

test('factory defaults to Claude and rejects unknown providers, bad options and empty or oversized messages', (t) => {
  const stateDir = directory(t);
  assert.equal(createAgent({ stateDir }).name, 'Claude');
  assert.throws(() => createAgent({ provider: 'constructor' }), /Unknown/);
  for (const provider of ['claude', 'codex']) {
    assert.throws(() => createAgent({ provider, stateDir, config: { answerLength: '__proto__' } }), /Bad/);
    const agent = createAgent({ provider, stateDir });
    for (const bad of [null, 7, '', '  ', 'a'.repeat(8001)]) assert.throws(() => agent.send(bad), /message/i);
    assert.throws(() => agent.configure({ effort: '\n' }), /Bad/);
    assert.throws(() => agent.configure({ answerLength: 'long' }), /Bad/);
    assert.equal(agent.state.agent, 'idle');
    agent.close();
  }
});

test('ChatGPT streams events, keeps memory, resumes after restart and resets only its own session', async (t) => {
  const stateDir = directory(t);
  const createClient = fakeClient(async function* () {
    yield start;
    yield { type: 'turn.started' };
    yield { type: 'item.completed', item: { type: 'reasoning', text: 'private' } };
    yield { type: 'item.started', item: call };
    yield { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: 'Welcome' }] } } };
    yield answer('Result.');
    yield end;
  });
  const config = { model: 'gpt-test', effort: 'medium', cwd: stateDir };
  const desk = { hidden: 0, hideCursor() { this.hidden++; } };
  const make = () => createAgent({ provider: 'codex', stateDir, desk, config, createClient });
  const agent = make();
  await agent.warm();
  const states = [], actions = [], texts = [];
  agent.on('state', (s) => states.push(s.agent));
  agent.on('action', (a) => actions.push([a.tool, a.desktop]));
  agent.on('text', (text) => texts.push(text));
  const result = next(agent, 'done');
  agent.send('read example.org weather reports');
  const done = await result;
  assert.equal(done.ok, true);
  assert.equal(done.summary, 'Result.');
  assert.ok(Number.isInteger(done.firstMs) && done.firstMs <= done.ms);
  assert.ok(!('cost' in done));
  // The thread id is saved when the turn succeeded: its state event comes at the end of the turn.
  assert.deepEqual(states, ['thinking', 'acting', 'thinking', 'thinking', 'idle']);
  assert.deepEqual(actions, [['web_open', 'user']]);
  assert.deepEqual(texts, ['Result.']);
  assert.equal(desk.hidden, 1);
  assert.equal(agent.state.session, start.thread_id);
  const file = path.join(stateDir, 'codex-session.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { opts, client, id } = createClient.calls[0];
  assert.equal(id, null);
  assert.equal(opts.sandboxMode, 'read-only');
  assert.equal(opts.approvalPolicy, 'never');
  assert.equal(opts.networkAccessEnabled, false);
  assert.equal(opts.webSearchMode, 'disabled');
  assert.equal(opts.model, 'gpt-test');
  assert.equal(opts.modelReasoningEffort, 'medium');
  assert.equal(client.config.features.shell_tool, false);
  assert.equal(client.config.features.unified_exec, false);
  assert.match(client.config.mcp_servers.pc.args[0], /mcp-server\.js$/);
  assert.equal(client.config.mcp_servers.pc.default_tools_approval_mode, 'approve');
  assert.equal('ANTHROPIC_API_KEY' in client.env, false);
  if (process.platform !== 'win32') assert.equal(fs.existsSync(client.env.PILOT_MCP_PIPE), true);
  assert.match(client.config.developer_instructions, /only the result.*one sentence.*15 words/);
  agent.close();
  assert.equal(fs.existsSync(client.env.PILOT_MCP_PIPE), false);

  const restarted = make();
  const second = next(restarted, 'done');
  restarted.send('read example.org weather reports');
  await second;
  assert.equal(createClient.calls[1].id, start.thread_id);
  assert.match(createClient.calls[1].input, /\n\n\[Pilot memory.*\n.*\n1\. web_open/);
  const dir = path.join(stateDir, 'turns');
  const journal = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(journal[1].hinted, true);
  assert.deepEqual(journal[0].tokens, { in: 40, out: 7, cacheRead: 9, cacheWrite: 3 });
  assert.equal(journal[0].steps[0].ok, true);
  assert.equal(journal[0].steps[0].target, 'example.org');
  assert.equal(createAgent({ stateDir }).state.session, null);
  restarted.reset();
  assert.equal(restarted.state.session, null);
  assert.equal(fs.existsSync(file), false);
});

test('ChatGPT starts a new thread after 30 idle minutes and resumes a recent one', async (t) => {
  const stateDir = directory(t), file = path.join(stateDir, 'codex-session.json');
  const createClient = fakeClient(async function* (run) {
    yield { type: 'thread.started', thread_id: run.id ?? 'codex-thread-' + createClient.calls.length };
    yield answer('Done.');
    yield end;
  });
  const make = () => createAgent({ provider: 'codex', stateDir, desk: {}, config: { cwd: stateDir }, createClient });
  const turn = async (agent) => { const d = next(agent, 'done'); agent.send('a task'); await d; agent.close(); };
  await turn(make());
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Date.now() - saved.last < 5000, 'the turn end writes the last-used time');
  await turn(make());
  assert.equal(createClient.calls[1].id, 'codex-thread-1');
  fs.writeFileSync(file, JSON.stringify({ ...saved, last: Date.now() - 31 * 60 * 1000 }));
  const old = make();
  assert.equal(old.state.session, 'codex-thread-1');
  await turn(old);
  assert.equal(createClient.calls[2].id, null);
  assert.equal(old.state.session, 'codex-thread-3');
});

test('ChatGPT queues parts in order and applies answer length, model and effort on the next turn', async (t) => {
  const createClient = fakeClient(async function* ({ input }) {
    yield start;
    yield answer(input);
    yield { ...end, total_cost_usd: 0.02 };
  });
  const agent = createAgent({ provider: 'codex', createClient, stateDir: directory(t), config: { answerLength: 'normal' } });
  const done = [];
  const finished = new Promise((r) => agent.on('done', (d) => { if (done.push(d) === 3) r(); }));
  agent.send('first');
  agent.send('second');
  agent.configure({ model: 'gpt-other', effort: 'high', answerLength: 'detailed' });
  agent.send('third');
  await finished;
  assert.deepEqual(done.map((d) => [d.ok, d.summary, d.firstMs, d.cost]), [
    [true, 'first', null, 0.02], [true, 'second', null, 0.02], [true, 'third', null, 0.02],
  ]);
  assert.match(createClient.calls[0].client.config.developer_instructions, /at most three sentences/);
  for (const { id, opts, client } of createClient.calls.slice(1)) {
    assert.equal(id, start.thread_id);
    assert.equal(opts.model, 'gpt-other');
    assert.equal(opts.modelReasoningEffort, 'high');
    assert.match(client.config.developer_instructions, /detailed answer/);
    assert.doesNotMatch(client.config.developer_instructions, /15 words/);
  }
  agent.close();
});

test('ChatGPT stop aborts the live stream, drops waiting parts and ignores late events', async (t) => {
  const createClient = fakeClient(async function* ({ signal }) {
    yield start;
    const stopped = new Promise((r) => signal.addEventListener('abort', r, { once: true }));
    yield { type: 'item.started', item: call };
    await stopped;
    yield answer('late');
  });
  const agent = createAgent({ provider: 'codex', createClient, stateDir: directory(t) });
  const acting = new Promise((r) => agent.on('state', (s) => { if (s.agent === 'acting') r(); }));
  const done = next(agent, 'done');
  agent.on('text', () => assert.fail('late text'));
  agent.send('long task');
  agent.send('queued');
  await acting;
  await agent.interrupt();
  assert.equal(createClient.calls.length, 1);
  assert.equal(createClient.calls[0].signal.aborted, true);
  assert.equal((await done).summary, 'Stopped.');
  assert.equal((await done).ok, false);
  assert.equal(agent.state.agent, 'idle');
  agent.send('stop immediately');
  await agent.interrupt();
  assert.equal(createClient.calls.length, 1);
});

test('ChatGPT handles failed, empty and offline streams without exposing diagnostics', async (t) => {
  const createClient = fakeClient(async function* ({ input }) {
    if (input === 'offline') throw new Error('private data');
    if (input === 'empty') yield end;
    else yield { type: input, error: { message: 'private data' }, message: 'private data' };
  });
  const agent = createAgent({ provider: 'codex', createClient, stateDir: directory(t) });
  for (const input of ['turn.failed', 'error', 'offline', 'empty']) {
    const error = next(agent, 'error');
    const done = next(agent, 'done');
    agent.send(input);
    assert.equal((await done).ok, false);
    assert.equal((await done).summary, await error);
    assert.match(await error, /^The agent stopped:/);
    assert.doesNotMatch(await error, /private data/);
    assert.equal(agent.state.agent, 'idle');
  }
  agent.close();
});

test('ChatGPT stores a failed tool as a lesson without the typed value', async (t) => {
  const stateDir = directory(t);
  const createClient = fakeClient(async function* () {
    yield start;
    yield { type: 'item.completed', item: { ...call, tool: 'web_type', arguments: { ref: 'e1', text: 'private value' },
      status: 'failed', error: { message: 'private diagnostic' } } };
    yield answer('Unable to type.');
    yield end;
  });
  const agent = createAgent({ provider: 'codex', stateDir, createClient });
  const done = next(agent, 'done');
  agent.send('fill the form');
  await done;
  const lessons = fs.readFileSync(path.join(stateDir, 'lessons.json'), 'utf8');
  assert.match(lessons, /web_type/);
  assert.doesNotMatch(lessons, /private/);
  agent.close();
});

test('a local tool that runs before the SDK start event still sends one action in the acting state', async (t) => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const createClient = fakeClient(async function* ({ client }) {
    const pc = client.config.mcp_servers.pc;
    const tools = new Client({ name: 'pilot-test', version: '1' });
    const item = { ...call, tool: 'wait', arguments: { ms: 1 } };
    try {
      await tools.connect(new StdioClientTransport({ command: pc.command, args: pc.args, env: { PILOT_MCP_PIPE: client.env.PILOT_MCP_PIPE } }));
      const result = await tools.callTool({ name: item.tool, arguments: item.arguments });
      yield { type: 'item.started', item };
      yield { type: 'item.completed', item: { ...item, result, status: 'completed' } };
      yield answer(result.content[0].text);
      yield end;
    } finally { await tools.close(); }
  });
  const agent = createAgent({ provider: 'codex', stateDir: directory(t), createClient });
  const actions = [];
  agent.on('action', (a) => actions.push([agent.state.agent, a.label]));
  const done = next(agent, 'done');
  agent.send('wait');
  assert.equal((await done).summary, 'Waited 1 ms.');
  assert.deepEqual(actions, [['acting', 'Wait 1 ms']]);
  agent.close();
});

test('the bundled app-server warms one thread without a model call and gates the live stdio tools', async (t) => {
  const { EventEmitter } = await import('node:events');
  const stateDir = directory(t);
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = stateDir;
  t.after(() => {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  });
  const desk = new EventEmitter();
  desk.ownEnvironment = () => 'browser';
  const agent = createAgent({ provider: 'codex', desk, stateDir, config: { cwd: stateDir, model: 'gpt-6-astra' } });
  t.after(() => agent.close());
  const [server, same] = await Promise.all([agent.warm(), agent.warm()]);
  assert.ok(server?.id);
  assert.equal(server, same);
  assert.equal(server.effort, 'low');
  assert.equal(agent.state.agent, 'idle');
  assert.equal(agent.session, null);
  assert.equal(desk.listenerCount('own'), 1);
  const [{ tools }] = await server.tools();
  assert.equal(tools.find((t) => t.name === 'web_open').deferLoading, false);
  assert.equal(tools.find((t) => t.name === 'drag').deferLoading, true);
  assert.match(server.config.developer_instructions, /headless browser/);
  const idle = await server.call({ tool: 'wait', arguments: { ms: 1 } });
  assert.equal(idle.success, false);
  assert.match(idle.contentItems[0].text, /No active turn/);
  const invalid = await server.call({ tool: 'wait', arguments: { ms: -1 } });
  assert.equal(invalid.success, false);
  // Keep the real thread and private MCP transport. Supply the model events locally.
  const responses = [];
  t.mock.method(server, 'write', (message) => {
    if (message.method === 'turn/start') {
      server.receive({ id: message.id, result: { turn: { id: 'turn-test' } } });
    } else responses.push(message);
  });
  const result = next(agent, 'done');
  agent.send('test a tool');
  await new Promise((resolve) => setImmediate(resolve));
  const params = { threadId: server.id, turnId: 'turn-test', namespace: 'pc', tool: 'wait', arguments: { ms: 1 } };
  server.receive({ method: 'item/tool/call', id: 8, params: { ...params, turnId: 'stale' } });
  assert.equal(responses[0].error.code, -32601);
  const action = next(agent, 'action');
  server.receive({ method: 'item/tool/call', id: 9, params });
  assert.equal((await action).label, 'Wait 1 ms');
  // A call the old deny rules stopped reaches the desk now.
  const free = await server.call({ tool: 'launch', arguments: { command: 'sudo true' } });
  assert.doesNotMatch(free.contentItems[0].text, /safety rule/);
  const emit = (method, fields) => server.receive({ method, params: { ...params, ...fields } });
  const usage = (inputTokens) => emit('thread/tokenUsage/updated', { tokenUsage: {
    total: { inputTokens: 70000 }, last: { inputTokens, cachedInputTokens: 4, cacheWriteInputTokens: 2, outputTokens: 5 },
  } });
  usage(40);
  emit('item/completed', { item: { type: 'dynamicToolCall', id: 'w1', tool: 'wait', arguments: { ms: 1 },
    success: true, contentItems: [{ type: 'inputText', text: 'Waited 1 ms.' }] } });
  usage(60);
  emit('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: 'Finished.' } });
  emit('turn/completed', { turn: { id: params.turnId, status: 'completed' } });
  assert.equal((await result).summary, 'Finished.');
  const dir = path.join(stateDir, 'turns');
  const line = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  assert.deepEqual(line.tokens, { in: 100, out: 10, cacheRead: 8, cacheWrite: 4 });
  // The size of the last model call, not the sum of the turn: src/providers/common.js BIG_CONTEXT.
  assert.equal(agent.saved.context, 60);
  assert.equal(line.steps[0].out, 'Waited 1 ms.');
  const pipe = agent.connection.bridge.pipe;
  await agent.close();
  assert.equal(desk.listenerCount('own'), 0);
  assert.equal(server.closed, true);
  assert.equal(fs.existsSync(pipe), false);
});

test('ChatGPT uses a single warm thread across turns, refreshes idle settings and releases listeners', async (t) => {
  const { EventEmitter } = await import('node:events');
  const desk = new EventEmitter();
  const createClient = fakeClient(async function* () {
    yield start;
    yield answer('Yes.');
    yield end;
  });
  const agent = createAgent({ provider: 'codex', stateDir: directory(t), desk, createClient });
  t.after(() => agent.close());
  await agent.warm();
  const send = async () => {
    const done = next(agent, 'done');
    agent.send('Ready?');
    assert.ok((await done).ok);
    return createClient.calls.at(-1);
  };
  const first = await send();
  assert.equal((await send()).client, first.client);
  agent.configure({ answerLength: 'normal' });
  const third = await send();
  assert.equal(third.id, start.thread_id);
  assert.match(third.client.config.developer_instructions, /at most three sentences/);
  assert.equal(third.client.legacy, false);
  assert.equal(fs.existsSync(first.client.env.PILOT_MCP_PIPE), false);
  assert.equal(desk.listenerCount('own'), 1);
  desk.emit('own', 'down');
  assert.notEqual((await send()).client, third.client);
  agent.close();
  assert.equal(desk.listenerCount('own'), 0);
});

test('outcome: the "RESULT: failed" last line marks a failed task and is cut; the prompt asks for it', () => {
  assert.deepEqual(outcome('Kitty is not installed.\nRESULT: failed'), { failed: true, text: 'Kitty is not installed.' });
  assert.deepEqual(outcome('No luck.\n  result: FAILED.  \n'), { failed: true, text: 'No luck.' });
  assert.deepEqual(outcome('RESULT: failed'), { failed: true, text: '' });
  // Only a whole last line counts.
  for (const t of ['The page says RESULT: failed for the test.', 'RESULT: failed\nBut then it worked.', 'Done.', '', null, undefined, 42]) {
    assert.equal(outcome(t).failed, false, String(t));
  }
  assert.equal(outcome(null).text, '');
  assert.match(promptFor('short'), /\nIf the task did not succeed, end your answer with the line: RESULT: failed\n/);
});

test('ChatGPT: a turn the agent marks "RESULT: failed" ends with done ok:false and the line never shows', async (t) => {
  const stateDir = directory(t);
  const createClient = fakeClient(async function* () {
    yield start;
    yield answer('The terminal did not open.\nRESULT: failed');
    yield end;
  });
  const agent = createAgent({ provider: 'codex', stateDir, desk: {}, config: { cwd: stateDir }, createClient });
  const texts = [], errors = [];
  agent.on('text', (x) => texts.push(x));
  agent.on('error', (e) => errors.push(e));
  const result = next(agent, 'done');
  agent.send('open a terminal');
  const done = await result;
  assert.deepEqual([done.ok, done.summary, texts, errors], [false, 'The terminal did not open.', ['The terminal did not open.'], []]);
  agent.close();
});

test('ChatGPT: a failed warm start gives no error; the message after it reports the failure', async (t) => {
  const createClient = () => { throw new Error('private data'); };
  const agent = createAgent({ provider: 'codex', createClient, stateDir: directory(t) });
  const errors = [];
  agent.on('error', (e) => errors.push(e));
  assert.equal(await agent.warm(), null);
  assert.deepEqual(errors, []);
  const done = next(agent, 'done');
  agent.send('hello');
  assert.equal((await done).ok, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^The agent stopped:/);
  agent.close();
});

test('ChatGPT: text before a tool call is narration, the last text is the answer; a question after tool work is answered once with the default', async (t) => {
  const stateDir = directory();
  const createClient = fakeClient(async function* ({ input }) {
    yield start;
    if (input === GO_ON) { yield answer('Επέλεξα A. Έγινε.'); yield end; return; }
    yield { type: 'item.completed', item: { type: 'agent_message', text: 'Click "Get verified".', phase: 'commentary' } };
    yield { type: 'item.started', item: call };
    yield { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: 'Welcome' }] } } };
    yield answer('Θέλεις A ή B;');
    yield end;
  });
  const agent = createAgent({ provider: 'codex', stateDir, desk: {}, config: { cwd: stateDir }, createClient });
  const texts = [], narrations = [], dones = [];
  agent.on('text', (x) => texts.push(x));
  agent.on('narration', (x) => narrations.push(x));
  agent.on('done', (d) => dones.push(d));
  const result = next(agent, 'done');
  agent.send('κάνε το');
  const done = await result;
  assert.deepEqual([done.ok, done.summary], [true, 'Επέλεξα A. Έγινε.']);
  assert.deepEqual(narrations, ['Click "Get verified".', 'Θέλεις A ή B;']);
  assert.deepEqual(texts, ['Επέλεξα A. Έγινε.']);
  assert.deepEqual(createClient.calls.map((c) => c.input.split('\n')[0]), ['κάνε το', GO_ON]);
  assert.equal(dones.length, 1);
  agent.close();
});

test('ChatGPT: the prompt carries the facts and the memory tool bridge is given the memory', async (t) => {
  const stateDir = directory();
  const createClient = fakeClient(async function* () { yield start; yield answer('ok'); yield end; });
  const agent = createAgent({ provider: 'codex', stateDir, desk: {}, config: { cwd: stateDir }, createClient });
  agent.memory.remember('site', 'https://shop.example.gr', 'user');
  const result = next(agent, 'done');
  agent.send('hello');
  await result;
  assert.match(createClient.calls[0].client.config.developer_instructions, /\[Pilot facts begin\][^]*- site: https:\/\/shop\.example\.gr/);
  agent.close();
});
