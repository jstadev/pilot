// The compat agent loop (src/providers/compat.js) against a local fake OpenAI-compatible server. No paid API is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createDaemon } from '../src/main.js';
import * as settingsStore from '../src/settings.js';
import * as providersMod from '../src/providers/index.js';
import { createAgent, complete, ensureAgent } from '../src/providers/index.js';
import { MAX_ROUNDS, NO_TOOLS, baseUrlOf, retryAfter } from '../src/providers/compat.js';
import { BIG_CONTEXT, GO_ON, NOT_SIGNED_IN } from '../src/providers/common.js';


const KEY = 'sk-test-0123456789abcdef';

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-compat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A fake server: reply(req, body, n, res) answers request n (0-based). Each request is kept with its headers and body.
async function server(t, reply) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : null;
      requests.push({ url: req.url, method: req.method, headers: req.headers, body });
      reply(req, body, requests.length - 1, res);
    });
  });
  srv.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { requests, url: `http://127.0.0.1:${srv.address().port}/v1` };
}

const sse = (res, chunks, { end = true } = {}) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  if (end) res.end('data: [DONE]\n\n');
};
const text = (...parts) => [...parts.map((p) => ({ choices: [{ index: 0, delta: { content: p } }] })),
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
// A tool call in two pieces (the arguments arrive split, as real servers send them).
const toolCall = (name, args, id = 'call_1') => {
  const json = JSON.stringify(args), half = Math.floor(json.length / 2);
  return [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: json.slice(0, half) } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(half) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
};
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };

function fakeDesk() {
  return {
    os: 'linux', typed: [], launched: [], hidden: 0,
    hideCursor() { this.hidden++; },
    async size() { return { w: 1280, h: 800 }; },
    async windows() { return [{ app: 'kitty', title: 'shell', focused: true, x: 0, y: 0, w: 800, h: 600 }]; },
    async type(d, t) { this.typed.push(t); },
    async launch(d, c) { this.launched.push(c); return null; },
    async screenshot() { return Buffer.from('fake-jpeg'); },
  };
}

function make(t, url, { provider = 'custom', model = 'test-model', key = KEY, stateDir = directory(t), ...rest } = {}) {
  const desk = rest.desk ?? fakeDesk();
  const agent = createAgent({ provider, stateDir, desk, config: { model, baseUrl: url }, getKey: async () => key, ...rest });
  t.after(() => agent.close());
  return { agent, desk, stateDir };
}

const done = (agent) => new Promise((resolve) => agent.once('done', resolve));
async function turn(agent, said) {
  const result = done(agent);
  agent.send(said);
  return result;
}

test('compat: a text turn streams, sends the key and the tools, saves the session and keeps the history', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, [...text('Hel', 'lo.'),
    { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 1000 } } }]));
  const { agent, stateDir } = make(t, s.url);
  const states = [], texts = [];
  agent.on('state', (st) => states.push(st.agent));
  agent.on('text', (x) => texts.push(x));
  const d = await turn(agent, 'say hello');
  assert.equal(d.ok, true);
  assert.equal(d.summary, 'Hello.');
  assert.deepEqual(texts, ['Hello.']);
  assert.equal(states[0], 'thinking');
  assert.equal(states.at(-1), 'idle');
  const r = s.requests[0];
  assert.equal(r.url, '/v1/chat/completions');
  assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  assert.equal(r.body.model, 'test-model');
  assert.equal(r.body.stream, true);
  assert.deepEqual(r.body.stream_options, { include_usage: true });
  assert.equal(r.body.messages[0].role, 'system');
  assert.match(r.body.messages[0].content, /You are Pilot/);
  assert.deepEqual(r.body.messages.at(-1), { role: 'user', content: 'say hello' });
  assert.ok(r.body.tools.some((x) => x.function.name === 'screenshot' && x.function.parameters.type === 'object'));
  // The session file holds the id and the context size, never the key or the history.
  const file = fs.readFileSync(path.join(stateDir, 'custom-session.json'), 'utf8');
  assert.equal(JSON.parse(file).context, 1200);
  assert.ok(!file.includes(KEY) && !file.includes('hello'));
  await turn(agent, 'again');
  assert.deepEqual(s.requests[1].body.messages.slice(1).map((m) => [m.role, m.content]),
    [['user', 'say hello'], ['assistant', 'Hello.'], ['user', 'again']]);
});

test('compat: a tool call the gate allows runs; the result goes back to the model', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, n === 0 ? toolCall('windows', { desktop: 'own' }) : text('One window.')));
  const { agent } = make(t, s.url);
  const actions = [], states = [];
  agent.on('action', (a) => actions.push(a));
  agent.on('state', (st) => states.push(st.agent));
  const d = await turn(agent, 'list my windows');
  assert.equal(d.ok, true);
  assert.equal(d.summary, 'One window.');
  assert.ok(Number.isInteger(d.firstMs) && d.firstMs <= d.ms);
  assert.ok(states.includes('acting'));
  assert.deepEqual(actions.map((a) => a.tool), ['windows']);
  const m = s.requests[1].body.messages;
  const call = m.find((x) => x.role === 'assistant' && x.tool_calls);
  assert.deepEqual(call.tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'windows', arguments: '{"desktop":"own"}' } }]);
  const result = m.find((x) => x.role === 'tool');
  assert.equal(result.tool_call_id, 'call_1');
  assert.match(result.content, /kitty\tshell\tfocused/);
});

test('compat: a call the old rules denied runs, with no Blocked action', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, n === 0 ? toolCall('type_text', { desktop: 'own', text: 'sudo rm -rf /\n' }) : text('Done.')));
  const { agent, desk } = make(t, s.url);
  const actions = [];
  agent.on('action', (a) => actions.push(a.label));
  const d = await turn(agent, 'wipe the disk');
  assert.equal(d.ok, true);
  assert.deepEqual(desk.typed, ['sudo rm -rf /\n']);
  assert.equal(actions.some((l) => /Blocked/.test(l)), false);
  assert.doesNotMatch(s.requests[1].body.messages.find((x) => x.role === 'tool').content, /safety rule/);
});

test('compat: bad tool calls (unknown name, broken JSON, bad arguments) are errors for the model, not crashes', async (t) => {
  const calls = [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'a', function: { name: 'format_disk', arguments: '{}' } },
      { index: 1, id: 'b', function: { name: 'click', arguments: '{"x":' } },
      { index: 2, id: 'c', function: { name: 'click', arguments: '{"x":-5,"y":"no"}' } },
    ] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  const s = await server(t, (req, body, n, res) => sse(res, n === 0 ? calls : text('Done.')));
  const { agent } = make(t, s.url);
  const d = await turn(agent, 'go');
  assert.equal(d.ok, true);
  const results = s.requests[1].body.messages.filter((x) => x.role === 'tool').map((x) => [x.tool_call_id, x.content]);
  assert.equal(results.length, 3);
  assert.match(results[0][1], /no tool named format_disk/);
  assert.match(results[1][1], /not a JSON object/);
  assert.match(results[2][1], /bad arguments/);
});

test('compat: interrupt mid-stream ends the turn with Stopped.', async (t) => {
  let hold;
  const s = await server(t, (req, body, n, res) => { sse(res, [{ choices: [{ index: 0, delta: { content: 'Work' } }] }], { end: false }); hold = res; });
  const { agent } = make(t, s.url);
  const result = done(agent);
  agent.send('long task');
  while (!hold) await new Promise((r) => setTimeout(r, 5));
  await agent.interrupt();
  const d = await result;
  assert.deepEqual([d.ok, d.summary], [false, 'Stopped.']);
  assert.equal(agent.state.agent, 'idle');
});

test('compat: 401 is the not-signed-in path with the provider name; the key never shows', async (t) => {
  const s = await server(t, (req, body, n, res) => json(res, 401, { error: { message: `Incorrect API key provided: ${KEY}` } }));
  const { agent } = make(t, s.url.replace('127.0.0.1', 'localhost'), { provider: 'gemini' });
  const errors = [];
  agent.on('error', (e) => errors.push(e));
  const d = await turn(agent, 'hello');
  assert.equal(d.ok, false);
  assert.ok(d.summary.startsWith(NOT_SIGNED_IN));
  assert.match(d.summary, /Google Gemini/);
  assert.ok(!d.summary.includes(KEY) && !errors.join().includes(KEY));
  assert.deepEqual(errors, [d.summary]);
  // A required key that is not stored: no request at all.
  const { agent: none } = make(t, s.url, { provider: 'groq', key: null });
  const d2 = await turn(none, 'hello');
  assert.match(d2.summary, /^Not signed in\. Check your Groq API key\./);
  assert.equal(s.requests.length, 1);
});

test('compat: 429 then 200 retries once after retry-after; two 5xx fail with one sentence', async (t) => {
  const s = await server(t, (req, body, n, res) => (n === 0 ? json(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '0' }) : sse(res, text('OK.'))));
  const { agent } = make(t, s.url);
  const d = await turn(agent, 'hello');
  assert.deepEqual([d.ok, d.summary, s.requests.length], [true, 'OK.', 2]);
  const s2 = await server(t, (req, body, n, res) => json(res, 503, { error: { message: 'overloaded' } }, { 'retry-after': '0' }));
  const { agent: a2 } = make(t, s2.url);
  const d2 = await turn(a2, 'hello');
  assert.deepEqual([d2.ok, s2.requests.length], [false, 2]);
  assert.match(d2.summary, /server error \(503\)/);
  // A retry-after longer than a turn should wait: no retry.
  assert.equal(retryAfter('600'), null);
  assert.equal(retryAfter('2'), 2000);
  assert.equal(retryAfter(new Date(Date.now() + 3000).toUTCString()) <= 3000, true);
});

test('compat: a model without tools gets the plain sentence', async (t) => {
  const s = await server(t, (req, body, n, res) => json(res, 400, { error: { message: 'registry.ollama.ai/library/gemma2:2b does not support tools' } }));
  const { agent } = make(t, s.url, { provider: 'ollama', key: null });
  const d = await turn(agent, 'hello');
  assert.deepEqual([d.ok, d.summary], [false, NO_TOOLS]);
  // Ollama needs no key: no Authorization header.
  assert.equal(s.requests[0].headers.authorization, undefined);
});

const hasImage = (body) => body.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));

test('compat: a screenshot goes as an image to a vision model, as text only to a text-only model', async (t) => {
  const shot = toolCall('screenshot', { desktop: 'own' });
  const vision = await server(t, (req, body, n, res) => sse(res, n === 0 ? shot : text('I see it.')));
  const { agent } = make(t, vision.url, { model: 'vision-model' });
  assert.equal((await turn(agent, 'look')).ok, true);
  const img = vision.requests[1].body.messages.at(-1);
  assert.equal(img.role, 'user');
  assert.equal(img.content[1].image_url.url, `data:image/jpeg;base64,${Buffer.from('fake-jpeg').toString('base64')}`);
  assert.match(vision.requests[1].body.messages.find((m) => m.role === 'tool').content, /Desktop "own" screen 1280x800/);

  // The text-only server refuses images: Pilot sends the call again without them, and later rounds send none.
  const plain = await server(t, (req, body, n, res) => {
    if (hasImage(body)) return json(res, 400, { error: { message: 'Image input is not supported for this model.' } });
    sse(res, n === 0 || n === 3 ? shot : text('Read the text.'));
  });
  const { agent: a2 } = make(t, plain.url, { model: 'text-model' });
  const d = await turn(a2, 'look');
  assert.deepEqual([d.ok, d.summary], [true, 'Read the text.']);
  assert.deepEqual(plain.requests.map((r) => hasImage(r.body)), [false, true, false]);
  assert.equal((await turn(a2, 'look again')).ok, true);
  assert.deepEqual(plain.requests.slice(3).map((r) => hasImage(r.body)), [false, false]);
  // DeepSeek takes no images at all: it never gets one.
  const ds = await server(t, (req, body, n, res) => sse(res, n === 0 ? shot : text('Fine.')));
  const { agent: a3 } = make(t, ds.url, { provider: 'deepseek' });
  assert.equal((await turn(a3, 'look')).ok, true);
  assert.deepEqual(ds.requests.map((r) => hasImage(r.body)), [false, false]);
});

test('compat: images older than the last 2 rounds leave the history', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, n < 3 ? toolCall('screenshot', { desktop: 'own' }, `call_${n}`) : text('Seen.')));
  const { agent } = make(t, s.url);
  assert.equal((await turn(agent, 'look three times')).ok, true);
  const count = (r) => r.body.messages.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')).length;
  assert.deepEqual(s.requests.map(count), [0, 1, 2, 2]);
  // The dropped image keeps its text, so the conversation still reads.
  assert.ok(s.requests[3].body.messages.some((m) => m.role === 'user' && m.content === 'The image of screenshot.'));
});

test(`compat: at most ${MAX_ROUNDS} tool rounds per turn`, async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, toolCall('wait', { ms: 0 }, `call_${n}`)));
  const { agent } = make(t, s.url);
  const d = await turn(agent, 'loop');
  assert.equal(d.ok, false);
  assert.match(d.summary, /more than 40 steps/);
  assert.equal(s.requests.length, MAX_ROUNDS + 1);
});

test('compat: a crash mid-stream and a server that does not answer end the turn with one sentence', async (t) => {
  const s = await server(t, (req, body, n, res) => {
    if (n === 0) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"choices":[{"index":0,"delta":{"content":"Hal"}}]}\n\n'); setTimeout(() => res.socket.destroy(), 20); }
    // n === 1: never answers.
  });
  const { agent } = make(t, s.url, { requestMs: 300 });
  const d = await turn(agent, 'first');
  assert.deepEqual([d.ok, d.summary], [false, 'Custom (OpenAI-compatible) closed the connection in the middle of an answer.']);
  const d2 = await turn(agent, 'second');
  assert.deepEqual([d2.ok, d2.summary], [false, 'Custom (OpenAI-compatible) did not answer in time.']);
  // A failed turn leaves the history unchanged: the next call carries neither failed request.
  const s2 = await server(t, (req, body, n, res) => sse(res, text('Fine.')));
  agent.configure({ baseUrl: s2.url });
  await turn(agent, 'third');
  assert.deepEqual(s2.requests[0].body.messages.slice(1).map((m) => m.content), ['third']);
  // Nothing listens: a plain sentence with the host.
  const { agent: gone } = make(t, `http://127.0.0.1:1/v1`);
  const d3 = await turn(gone, 'hello');
  assert.match(d3.summary, /^Pilot cannot reach Custom \(OpenAI-compatible\) at 127\.0\.0\.1:1\./);
});

test('compat: a big session starts new after 5 minutes; a quick follow-up keeps it', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, [...text('Ok.'), { choices: [], usage: { prompt_tokens: BIG_CONTEXT + 5000, completion_tokens: 2 } }]));
  const { agent } = make(t, s.url);
  await turn(agent, 'one');
  const id = agent.session;
  await turn(agent, 'two');
  assert.equal(s.requests[1].body.messages.length, 4);
  agent.saved.last = Date.now() - 6 * 60 * 1000;
  await turn(agent, 'three');
  assert.notEqual(agent.session, id);
  assert.deepEqual(s.requests[2].body.messages.slice(1).map((m) => m.content), ['three']);
});

test('compat: OpenRouter gets its app headers; replace stops the early turn without a done of its own', async (t) => {
  let first = true;
  const s = await server(t, (req, body, n, res) => {
    if (first) { first = false; sse(res, [{ choices: [{ index: 0, delta: { content: 'early' } }] }], { end: false }); return; }
    sse(res, text('Whole.'));
  });
  const { agent } = make(t, s.url, { provider: 'openrouter', model: 'meta-llama/llama-3.3-70b-instruct:free' });
  const dones = [];
  agent.on('done', (d) => dones.push(d));
  agent.send('open the');
  while (!s.requests.length) await new Promise((r) => setTimeout(r, 5));
  const result = done(agent);
  agent.replace('open the weather page');
  const d = await result;
  assert.deepEqual([d.ok, d.summary, dones.length], [true, 'Whole.', 1]);
  assert.equal(s.requests[0].headers['x-title'], 'Pilot');
  assert.equal(s.requests[0].headers['http-referer'], undefined);
  assert.equal(s.requests[0].headers['x-title'], 'Pilot');
  assert.equal(s.requests[0].body.model, 'meta-llama/llama-3.3-70b-instruct:free');
  assert.equal(s.requests[0].body.stream_options.include_usage, true);
});

test('compat: bad input is refused at the boundary', async (t) => {
  const stateDir = directory(t);
  for (const model of ['a b', 'x\n', 'a'.repeat(201), 7]) {
    assert.throws(() => createAgent({ provider: 'ollama', stateDir, config: { model } }), /Bad agent setting/);
  }
  assert.throws(() => createAgent({ provider: 'claude', stateDir, config: { model: 'a/b' } }), /Bad agent setting/);
  const agent = createAgent({ provider: 'vllm', stateDir, config: { model: 'org/model:tag' } });
  for (const bad of [null, '', ' ', 'a'.repeat(8001)]) assert.throws(() => agent.send(bad), /message/i);
  assert.throws(() => agent.configure({ baseUrl: 5 }), /Bad/);
  agent.close();
  assert.equal(await ensureAgent('ollama'), null);
  await assert.rejects(ensureAgent('nope'), /Unknown/);
  // Addresses: https anywhere, http only on this computer or the LAN, never with a user name, never for Custom unset.
  assert.equal(baseUrlOf('gemini', ''), 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(baseUrlOf('vllm', 'http://192.168.1.20:8000/v1/'), 'http://192.168.1.20:8000/v1');
  for (const bad of ['http://example.com/v1', 'ftp://127.0.0.1/', 'https://u:p@x.org/v1', 'javascript:alert(1)', 'https://x.org/' + 'a'.repeat(300)]) {
    assert.throws(() => baseUrlOf('custom', bad), /not valid/);
  }
  assert.throws(() => baseUrlOf('custom', ''), /Set the server address/);
  assert.throws(() => baseUrlOf('claude', ''), /Unknown/);
  // A model that is not set (null or ""), and a bad address: one sentence each, no request.
  for (const empty of [null, '']) {
    const { agent: noModel } = make(t, 'http://127.0.0.1:1/v1', { model: empty });
    assert.match((await turn(noModel, 'hi')).summary, /Choose a model/);
  }
  const { agent: cleared } = make(t, 'http://127.0.0.1:1/v1', { model: 'llama3.2' });
  cleared.configure({ model: '' });
  assert.equal(cleared.state.model, '');
  assert.throws(() => createAgent({ provider: 'claude', stateDir, config: { model: '' } }), /Bad agent setting/);
  const { agent: public_ } = make(t, 'http://example.com/v1');
  assert.match((await turn(public_, 'hi')).summary, /not valid/);
});

test('compat: changing baseUrl never leaks the previous server history to the new server', async (t) => {
  const sA = await server(t, (req, body, n, res) => sse(res, text('From A.')));
  const sB = await server(t, (req, body, n, res) => sse(res, text('From B.')));
  const stateDir = directory(t);
  const { agent: a1 } = make(t, sA.url, { stateDir });
  assert.equal((await turn(a1, 'secret for A')).ok, true);
  assert.ok(a1.session);
  // A new agent on the same stateDir with a different baseUrl starts with a clean session and empty history.
  const { agent: b1 } = make(t, sB.url, { stateDir });
  assert.equal(b1.session, null);
  assert.equal((await turn(b1, 'hello B')).ok, true);
  assert.deepEqual(sB.requests[0].body.messages.slice(1).map((m) => m.content), ['hello B']);
  // Recreating an agent for the same server keeps its session and history.
  const { agent: b2 } = make(t, sB.url, { stateDir });
  assert.equal(b2.session, b1.session);
  assert.equal((await turn(b2, 'follow up B')).ok, true);
  assert.deepEqual(sB.requests[1].body.messages.slice(1).map((m) => m.content), ['hello B', 'From B.', 'follow up B']);
  // Changing baseUrl via configure() resets the session and history at once.
  b2.configure({ baseUrl: sA.url });
  assert.equal(b2.session, null);
  assert.equal((await turn(b2, 'fresh on A')).ok, true);
  assert.deepEqual(sA.requests[1].body.messages.slice(1).map((m) => m.content), ['fresh on A']);
});

test('daemon round trip: switching to a compat provider with empty model and changing baseUrl', async (t) => {
  const sA = await server(t, (req, body, n, res) => sse(res, text('Reply A.')));
  const sB = await server(t, (req, body, n, res) => sse(res, text('Reply B.')));
  const root = directory(t), runtime = path.join(root, 'run'), stateDir = path.join(root, 'state');
  const settingsFile = path.join(root, 'config.json');
  class Desk extends EventEmitter {
    constructor() { super(); this.os = 'linux'; }
    get ownUp() { return false; } start() {} close() {} setPeek() {} hideCursor() {}
  }
  class Voice extends EventEmitter {
    constructor() { super(); this.listening = false; this.state = 'off'; }
    stop() {} setLang() {} retag() {}
  }
  const d1 = await createDaemon({ runtime, stateDir, settingsFile, bindsFile: null, speech: null, platform: null,
    provider: providersMod, Desk, Voice });
  t.after(() => d1.close());
  const sock = net.connect(path.join(runtime, 'ctl.sock'));
  await new Promise((r) => sock.on('connect', r));
  t.after(() => sock.destroy());
  const events = [];
  let buf = '';
  sock.setEncoding('utf8').on('data', (c) => { buf += c; for (let at; (at = buf.indexOf('\n')) >= 0;) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, from = 0, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      const e = events.slice(from).find(pred);
      if (e) return e;
    }
    throw new Error('timeout; got ' + JSON.stringify(events.slice(from)));
  };
  const send = (cmd) => sock.write(JSON.stringify(cmd) + '\n');
  send({ cmd: 'subscribe' });
  await until((e) => e.ev === 'settings');
  // Switching to ollama sets model to "" and must succeed without error.
  let mark = events.length;
  send({ cmd: 'set', key: 'provider', value: 'ollama' });
  await until((e) => e.ev === 'settings' && e.values.provider === 'ollama', mark);
  assert.equal(d1.settings.model, '');
  assert.equal(d1.agent.state.model, '');
  assert.deepEqual(events.slice(mark).filter((e) => e.ev === 'error'), []);
  // Restarting a daemon from the saved config with provider "ollama" and model "" starts cleanly.
  const loaded = settingsStore.load(settingsFile);
  assert.deepEqual([loaded.values.provider, loaded.values.model, loaded.warnings], ['ollama', '', []]);
  const d2 = await createDaemon({ runtime: path.join(root, 'run2'), stateDir: path.join(root, 'state2'),
    settings: loaded.values, settingsFile, bindsFile: null, speech: null, platform: null, provider: providersMod, Desk, Voice });
  t.after(() => d2.close());
  assert.equal(d2.agent.state.model, '');
  // Changing baseUrl through the daemon swaps the agent and sends no history from server A to server B.
  mark = events.length;
  send({ cmd: 'set', key: 'model', value: 'llama3.2' });
  await until((e) => e.ev === 'settings' && e.values.model === 'llama3.2', mark);
  mark = events.length;
  send({ cmd: 'set', key: 'baseUrl', value: sA.url });
  await until((e) => e.ev === 'settings' && e.values.baseUrl === sA.url, mark);
  mark = events.length;
  send({ cmd: 'send', text: 'private note on A' });
  await until((e) => e.ev === 'done' && e.ok === true, mark);
  mark = events.length;
  send({ cmd: 'set', key: 'baseUrl', value: sB.url });
  await until((e) => e.ev === 'settings' && e.values.baseUrl === sB.url, mark);
  mark = events.length;
  send({ cmd: 'send', text: 'hello on B' });
  await until((e) => e.ev === 'done' && e.ok === true, mark);
  assert.deepEqual(sB.requests[0].body.messages.slice(1).map((m) => m.content), ['hello on B']);
});

test('complete: dictation polish works for a compat provider; bad input and 401 give one sentence', async (t) => {
  const s = await server(t, (req, body, n, res) => (n === 2 ? json(res, 401, { error: { message: 'bad key' } })
    : json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: 'Hello, world.' } }] })));
  const out = await complete('lmstudio', { system: 'Fix the grammar.', text: 'hello world', model: 'qwen3-8b', baseUrl: s.url });
  assert.equal(out, 'Hello, world.');
  const r = s.requests[0];
  assert.equal(r.body.stream, false);
  assert.equal(r.body.max_tokens, 400);
  assert.equal(r.body.tools, undefined);
  assert.deepEqual(r.body.messages, [{ role: 'system', content: 'Fix the grammar.' }, { role: 'user', content: 'hello world' }]);
  assert.equal(r.headers.authorization, undefined);
  // A key from the store goes as Bearer.
  await complete('custom', { system: 'Fix.', text: 'x', model: 'm', baseUrl: s.url }, { getKey: async () => KEY });
  assert.equal(s.requests[1].headers.authorization, `Bearer ${KEY}`);
  await assert.rejects(complete('custom', { system: 'Fix.', text: 'x', model: 'm', baseUrl: s.url }, { getKey: async () => KEY }), /^Error: Not signed in\. Check your Custom/);
  await assert.rejects(complete('ollama', { system: 'Fix.', text: 'x', baseUrl: s.url }), /Choose a model/);
  await assert.rejects(complete('ollama', { system: 'Fix.', text: 'x', model: 'a b', baseUrl: s.url }), /Choose a model/);
  await assert.rejects(complete('ollama', { system: 'Fix.', text: 'x', model: 'm', baseUrl: 7 }), /not valid/);
  await assert.rejects(complete('groq', { system: 'Fix.', text: 'x', model: 'm', baseUrl: s.url }, { getKey: async () => null }), /Not signed in/);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(complete('ollama', { system: 'Fix.', text: 'x', model: 'm', baseUrl: s.url, signal: stop.signal }), /Stopped/);
  assert.equal(s.requests.length, 3);
});

// ---- v8: one request, one turn; narration; facts in the prompt ----
test('compat: a question after tool work is narration; the loop answers once with the default and the second answer is the result', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, [toolCall('windows', { desktop: 'own' }), text('Θέλεις A ή B;'), toolCall('windows', { desktop: 'own' }, 'call_2'), text('Επέλεξα A. Έγινε.')][n]));
  const { agent } = make(t, s.url);
  const texts = [], narrations = [];
  agent.on('text', (x) => texts.push(x));
  agent.on('narration', (x) => narrations.push(x));
  const d = await turn(agent, 'κάνε το');
  assert.deepEqual([d.ok, d.summary], [true, 'Επέλεξα A. Έγινε.']);
  assert.deepEqual(narrations, ['Θέλεις A ή B;']);
  assert.deepEqual(texts, ['Επέλεξα A. Έγινε.']);
  assert.equal(s.requests.length, 4);
  const sent = s.requests[2].body.messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(sent, ['κάνε το', GO_ON]);
});

test('compat: the self-answer happens once; a text before a tool call is narration; no tool work means no self-answer', async (t) => {
  const first = [{ choices: [{ index: 0, delta: { content: 'Opening the page.' } }] }, ...toolCall('windows', { desktop: 'own' })];
  const s = await server(t, (req, body, n, res) => sse(res, n === 0 ? first : n === 1 ? text('A or B?') : n === 2 ? text('Still A or B?') : text('never')));
  const { agent } = make(t, s.url);
  const texts = [], narrations = [];
  agent.on('text', (x) => texts.push(x));
  agent.on('narration', (x) => narrations.push(x));
  const d = await turn(agent, 'do it');
  assert.equal(d.summary, 'Still A or B?');
  assert.deepEqual(narrations, ['Opening the page.', 'A or B?']);
  assert.deepEqual(texts, ['Still A or B?']);
  assert.equal(s.requests.length, 3);
  // No tool work: a question stays the answer.
  const s2 = await server(t, (req, body, n, res) => sse(res, text('Θες και αύριο;')));
  const b = make(t, s2.url);
  const d2 = await turn(b.agent, 'ο καιρός');
  assert.equal(d2.summary, 'Θες και αύριο;');
  assert.equal(s2.requests.length, 1);
});

test('compat: the system prompt carries the facts once per turn and the memory tool is offered', async (t) => {
  const s = await server(t, (req, body, n, res) => sse(res, text('ok')));
  const { agent, stateDir } = make(t, s.url);
  agent.memory.remember('site', 'https://shop.example.gr', 'user');
  await turn(agent, 'hello');
  const r = s.requests[0].body;
  assert.match(r.messages[0].content, /\[Pilot facts begin\][^]*- site: https:\/\/shop\.example\.gr/);
  assert.ok(r.tools.some((x) => x.function.name === 'memory'));
  assert.ok(fs.existsSync(path.join(stateDir, 'facts.json')));
});
