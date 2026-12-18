// Agent: the one Pilot agent loop for every "compat" provider of catalog.js (Gemini, OpenRouter, Mistral, xAI, DeepSeek,
// Groq, Together, Ollama, LM Studio, vLLM, Custom) over the OpenAI-compatible Chat Completions API. Pilot runs the tools
// itself: each call passes the safety rules of safety.js (the same hook and handler checks as claude.js) before it acts.
// The history stays in memory (per session id, kept across a provider swap); the session file holds the id and the size.
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { preToolUse } from '../safety.js';
import { redact } from '../redact.js';
import { byId, isCompat } from './catalog.js';
import { NOT_SIGNED_IN, Provider, STOPPED, outcome, promptFor, stepInput, validateText } from './common.js';

export const MAX_ROUNDS = 40;
export const NO_TOOLS = 'This model cannot use tools. Choose another model.';
export const NO_MODEL = 'Choose a model for this provider in the settings.';
// A long reasoning model can think a while before its first byte; a stream that stops sending for IDLE_MS is dead.
export const REQUEST_MS = 90000;
export const IDLE_MS = 60000;
// One retry after a 429 or 5xx; a longer retry-after than this is a failure now, not a frozen turn.
const RETRY_MAX_MS = 20000, RETRY_DEFAULT_MS = 1500;
// Limits of one model answer: text, the arguments of one tool call, one SSE line, tool calls per answer.
const MAX_TEXT = 200000, MAX_ARGS = 100000, MAX_LINE = 1 << 20, MAX_CALLS = 32;
// Screenshots of the last KEEP_IMAGES rounds stay in the history; older ones cost tokens on every call for nothing.
const KEEP_IMAGES = 2;

// The history of each session: one per session file, so a swap to another provider and back keeps the conversation.
const histories = new Map();
// The models that refused an image: their tool results go as text only.
const textOnly = new Set();

// Normalized server address for session isolation: empty falls back to the catalog default.
function serverKey(id, baseUrl) {
  const raw = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : byId(id)?.baseUrl ?? '';
  if (!raw) return '';
  try { return new URL(raw).href.replace(/\/+$/, ''); } catch { return raw.replace(/\/+$/, ''); }
}

// The address of a compat provider: settings baseUrl or the catalog URL. http only to this computer or the LAN, so a
// key never crosses the internet in clear text.
export function baseUrlOf(id, baseUrl) {
  const entry = byId(id);
  if (!isCompat(id)) throw new ApiError('setup', 'Unknown agent provider.');
  const raw = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : entry.baseUrl;
  if (!raw) throw new ApiError('setup', `Set the server address for ${entry.name} in the settings.`);
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (raw.length > 300 || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || (url.protocol === 'http:' && !privateHost(url.hostname))) {
    throw new ApiError('setup', `The server address for ${entry.name} is not valid. Use https, or http on this computer or your network.`);
  }
  return url.href.replace(/\/+$/, '');
}

function privateHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.lan')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return net.isIPv6(h) && (h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h));
}

// The stored key of the provider (keys.js of the keys lane, loaded on first use). null: no key, no Authorization.
async function storedKey(id) {
  const { getKey } = await import('./keys.js');
  const key = await getKey(id);
  return typeof key === 'string' && key ? key : null;
}

export function headers(id, key) {
  const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) h.authorization = `Bearer ${key}`;
  // OpenRouter's app name: X-OpenRouter-Title is the current header, X-Title the older one. No HTTP-Referer: the repo is
  // private and a referer would tie each user to one web address.
  if (id === 'openrouter') Object.assign(h, { 'x-title': 'Pilot', 'x-openrouter-title': 'Pilot' });
  return h;
}

// A failure as one plain sentence of Pilot (never a response body: it can echo a part of the key). kind lets the loop
// react. Any other error can hold private text and becomes STOPPED.
export class ApiError extends Error {
  constructor(kind, message, status = 0) { super(message); this.kind = kind; this.status = status; }
}

function failure(status, detail, name) {
  if (status === 401 || status === 403) return new ApiError('auth', `${NOT_SIGNED_IN} Check your ${name} API key.`, status);
  if (status >= 400 && status < 500 && status !== 429) {
    if (/\b(?:image|images|vision|multimodal|modalit)/i.test(detail)) return new ApiError('image', `${name} refused the image.`, status);
    if (/\b(?:tools?|tool[_ ]?(?:use|calls?|choice)|function[_ ]?call\w*|functions)\b/i.test(detail)) return new ApiError('tools', NO_TOOLS, status);
    return new ApiError('refused', `${name} refused the request (${status}). Check the model name.`, status);
  }
  if (status === 429) return new ApiError('busy', `${name} is over its rate limit now. Try again in a minute.`, status);
  return new ApiError('server', `${name} had a server error (${status}). Try again soon.`, status);
}

// Seconds or an HTTP date -> ms to wait, at least 0. null: longer than a turn should freeze.
export function retryAfter(value, now = Date.now()) {
  if (value == null || value === '') return RETRY_DEFAULT_MS;
  const s = Number(value);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(value) - now;
  if (!Number.isFinite(ms)) return RETRY_DEFAULT_MS;
  return ms > RETRY_MAX_MS ? null : Math.max(0, ms);
}

const pause = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

// One POST to <base>/chat/completions with a timeout and one retry after a 429 or 5xx. Returns the Response.
// signal: the turn's stop.
async function post({ url, id, name, key, body, signal, requestMs }) {
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(requestMs);
    let res;
    try {
      res = await fetch(`${url}/chat/completions`, { method: 'POST', headers: headers(id, key), body: JSON.stringify(body),
        signal: AbortSignal.any([signal, timeout]), redirect: 'error' });
    } catch (e) {
      if (signal.aborted) throw e;
      if (timeout.aborted) throw new ApiError('timeout', `${name} did not answer in time.`);
      throw new ApiError('network', `Pilot cannot reach ${name} at ${new URL(url).host}. Check that it runs and try again.`);
    }
    if (res.ok) return res;
    // The body says why (a tool or image refusal); only its first 4 kB are read, and they never leave this function.
    const detail = await res.text().then((t) => t.slice(0, 4096), () => '');
    const err = failure(res.status, detail, name);
    const retry = (err.kind === 'busy' || err.kind === 'server') && attempt === 0 ? retryAfter(res.headers.get('retry-after')) : null;
    if (retry === null) throw err;
    await pause(retry, signal);
    if (signal.aborted) throw new Error('Stopped.');
  }
}

// The SSE stream of one answer -> { text, calls: [{ id, name, args }], finish, usage }. onCall(name) at the first
// sign of each tool call (the phase turns to acting before the arguments are complete).
async function readStream(res, { signal, idleMs, name, onCall }) {
  const out = { text: '', calls: [], finish: null, usage: null };
  const decoder = new TextDecoder();
  let buffer = '', idle = false, timer;
  const reader = res.body.getReader();
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; reader.cancel().catch(() => {}); }, idleMs); };
  const stop = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  const line = (raw) => {
    const l = raw.trim();
    if (!l.startsWith('data:')) return;
    const data = l.slice(5).trim();
    if (data === '[DONE]') { out.finish ??= 'stop'; return; }
    let chunk;
    try { chunk = JSON.parse(data); } catch { throw new ApiError('broken', `${name} sent an answer Pilot cannot read.`); }
    if (chunk?.error) {
      const status = Number(chunk.error.code) || Number(chunk.error.status) || 500;
      throw failure(status >= 400 && status < 600 ? status : 500, String(chunk.error.message ?? ''), name);
    }
    if (chunk?.usage) out.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const d = choice.delta ?? {};
    if (typeof d.content === 'string') {
      out.text += d.content;
      if (out.text.length > MAX_TEXT) throw new ApiError('broken', `${name} sent a too long answer.`);
    }
    for (const t of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const i = Number.isInteger(t?.index) ? t.index : out.calls.length;
      if (i < 0 || i >= MAX_CALLS) throw new ApiError('broken', `${name} asked for too many tools at once.`);
      const call = out.calls[i] ??= { id: '', name: '', args: '' };
      if (typeof t.id === 'string' && t.id) call.id = t.id;
      if (typeof t.function?.name === 'string') {
        if (!call.name) onCall();
        call.name += t.function.name;
      }
      if (typeof t.function?.arguments === 'string') call.args += t.function.arguments;
      else if (t.function?.arguments && typeof t.function.arguments === 'object') call.args = JSON.stringify(t.function.arguments);
      if (call.args.length > MAX_ARGS || call.name.length > 200) throw new ApiError('broken', `${name} sent a too long tool call.`);
    }
    if (choice.finish_reason) out.finish = choice.finish_reason;
  };
  try {
    arm();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      buffer += decoder.decode(value, { stream: true });
      let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        line(buffer.slice(0, n));
        buffer = buffer.slice(n + 1);
      }
      if (buffer.length > MAX_LINE) throw new ApiError('broken', `${name} sent an answer Pilot cannot read.`);
    }
    line(buffer + decoder.decode());
  } catch (e) {
    if (idle) throw new ApiError('timeout', `${name} stopped sending in the middle of an answer.`);
    if (signal.aborted || e instanceof ApiError) throw e;
    throw new ApiError('network', `${name} closed the connection in the middle of an answer.`);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) throw new Error('Stopped.');
  if (idle) throw new ApiError('timeout', `${name} stopped sending in the middle of an answer.`);
  // A stream that ends without a finish reason or [DONE] was cut off.
  if (!out.finish) throw new ApiError('network', `${name} closed the connection in the middle of an answer.`);
  out.calls = out.calls.filter(Boolean);
  return out;
}

// One answer without tools and without a stream (complete.js, the dictation polish).
export async function chatOnce(id, { model, baseUrl, system, text, maxTokens, signal, requestMs = REQUEST_MS, key }) {
  const name = byId(id).name;
  const url = baseUrlOf(id, baseUrl);
  if (key === undefined) key = byId(id).key === 'none' ? null : await storedKey(id).catch(() => null);
  if (!key && byId(id).key === 'required') throw new ApiError('auth', `${NOT_SIGNED_IN} Check your ${name} API key.`);
  const res = await post({ url, id, name, key, signal: signal ?? new AbortController().signal, requestMs,
    body: { model, messages: [{ role: 'system', content: system }, { role: 'user', content: text }], max_tokens: maxTokens, stream: false } });
  const body = await res.json().catch(() => null);
  const answer = body?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string') throw new ApiError('broken', `${name} sent an answer Pilot cannot read.`);
  return answer;
}

// The Pilot tools for the API: name, description, JSON Schema of the zod shape (input side: defaults are optional).
export function toolSpecs(defs, z) {
  return defs.map((d) => {
    const { $schema, ...parameters } = z.toJSONSchema(z.object(d.inputSchema), { io: 'input', unrepresentable: 'any' });
    return { type: 'function', function: { name: d.name, description: d.description, parameters } };
  });
}

const callId = () => `call${randomBytes(6).toString('hex').slice(0, 9)}`;
const isImageMessage = (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url');
// An image message as text only (an older round, or a model without images).
const withoutImage = (m) => ({ role: 'user', content: m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n') || 'An image was here.' });
function dropOldImages(history) {
  let kept = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (isImageMessage(history[i]) && ++kept > KEEP_IMAGES) history[i] = withoutImage(history[i]);
  }
}

export class Agent extends Provider {
  // id: a compat catalog id. getKey (tests): (id) -> key or null; the default reads keys.js. requestMs, idleMs: timeouts.
  constructor({ provider, getKey, requestMs = REQUEST_MS, idleMs = IDLE_MS, ...options } = {}) {
    if (!isCompat(provider)) throw new Error('Unknown agent provider.');
    // Compat needs no agent program: nothing to find or download.
    super({ ...options, binaries: { find: () => 'http', ensure: async () => 'http' } }, null, `${provider}-session.json`, provider);
    this.entry = byId(provider);
    this.name = this.entry.name;
    this.baseUrl = options.config?.baseUrl ?? '';
    this.getKey = getKey ?? storedKey;
    this.requestMs = requestMs;
    this.idleMs = idleMs;
    this.queue = [];
    this.active = null;
    const server = serverKey(provider, this.baseUrl);
    // A new server address never inherits the session or history of another server.
    if (this.saved?.baseUrl !== undefined && this.saved.baseUrl !== server) {
      this.session = null;
      this.saved = null;
    }
    const kept = histories.get(this.file);
    this.messages = kept && kept.session === this.session && kept.baseUrl === server ? kept.messages : [];
  }

  loaded() { return !!this.tools; }

  // The tool code (zod, the desk, the browser) loads with the first warm or message, not with the daemon.
  async loadSdk() {
    if (this.tools) return;
    const [{ toolDefinitions }, { z }] = await Promise.all([import('../tools.js'), import('zod')]);
    const defs = toolDefinitions({
      agentName: this.name, desk: this.desk, web: this.web, dataDir: this.stateDir,
      canRun: () => !!this.active && !this.active.controller.signal.aborted,
      onAction: (a) => {
        const turn = this.active;
        if (!turn || turn.controller.signal.aborted) return;
        this.emit('action', { ...a, label: turn.clean(a.label) });
      },
    });
    this.tools ??= { defs: new Map(defs.map((d) => [d.name, d])), specs: toolSpecs(defs, z), z };
  }

  configure({ baseUrl = this.baseUrl, ...rest } = {}) {
    if (typeof baseUrl !== 'string') throw new Error('Bad agent setting.');
    const changed = serverKey(this.id, baseUrl) !== serverKey(this.id, this.baseUrl);
    this.baseUrl = baseUrl;
    if (changed) this.reset();
    super.configure(rest);
  }

  // Nothing to start: the warm loads the tools, so the first message does not wait for them.
  warm() {
    if (this.hold()) return this.fetching;
    if (!this.active && !this.queue.length) this.freshen();
    return Promise.resolve(true);
  }

  // at: only for a message that waited for the tool code: its turn is timed from when the user sent it.
  send(text, at) {
    validateText(text);
    if (this.hold(text)) return;
    if (!this.active && !this.queue.length) this.freshen(at);
    this.queue.push({ text, at });
    this.next();
  }

  next() {
    if (this.active || !this.queue.length) return;
    const { text, at } = this.queue.shift();
    // history: the turn writes only to the history it started with (a reset during the turn starts a new one).
    const turn = { controller: new AbortController(), at: at ?? Date.now(), firstMs: null, rounds: 0, clean: (t) => redact(t),
      history: this.messages, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }, context: null };
    this.active = turn;
    this.memory.start();
    const hint = this.memory.said(text);
    this.setPhase('thinking');
    turn.finished = this.run(turn, hint ? `${text}\n\n${hint}` : text);
  }

  // The request changed while its early text ran (voice early start): stop that turn without an answer of its own and
  // send the whole request.
  replace(text) {
    validateText(text);
    this.held.length = 0;
    this.queue.length = 0;
    if (this.active) {
      this.active.replaced = true;
      this.active.controller.abort();
    }
    this.send(text);
  }

  async interrupt() {
    this.drop();
    this.queue.length = 0;
    const turn = this.active;
    if (!turn) return;
    turn.controller.abort();
    await turn.finished;
  }

  close() {
    this.drop();
    this.queue.length = 0;
    if (this.active) this.active.controller.abort();
    this.setPhase('idle');
  }

  reset() {
    super.reset();
    this.messages = [];
    histories.delete(this.file);
  }

  async run(turn, input) {
    const { signal } = turn.controller;
    const start = turn.history.length;
    try {
      if (!this.model) throw new ApiError('setup', NO_MODEL);
      const url = baseUrlOf(this.id, this.baseUrl);
      // getKey can answer at once or with a promise; a store that fails counts as no key.
      const key = this.entry.key === 'none' ? null : await Promise.resolve().then(() => this.getKey(this.id)).catch(() => null);
      if (!key && this.entry.key === 'required') throw new ApiError('auth', `${NOT_SIGNED_IN} Check your ${this.name} API key.`);
      if (key) turn.clean = (t) => redact(t, [key]);
      await this.loadSdk();
      turn.history.push({ role: 'user', content: input });
      for (;;) {
        if (signal.aborted) return;
        const answer = await this.call(turn, { url, key });
        if (signal.aborted) return;
        const text = answer.text.trim();
        if (!answer.calls.length) {
          turn.history.push({ role: 'assistant', content: answer.text });
          turn.answer = turn.clean(text);
          turn.complete = true;
          const said = outcome(turn.answer).text;
          if (said) this.emit('text', said);
          return;
        }
        if (turn.rounds >= MAX_ROUNDS) throw new ApiError('rounds', `The task needed more than ${MAX_ROUNDS} steps, so Pilot stopped it.`);
        turn.rounds++;
        if (text) {
          const said = outcome(turn.clean(text)).text;
          if (said) this.emit('text', said);
        }
        await this.act(turn, answer, text);
      }
    } catch (e) {
      if (!signal.aborted) turn.failure = e instanceof ApiError ? e.message : STOPPED;
    } finally {
      // A failed turn leaves the history as it was; a stopped one keeps its complete rounds (the actions happened).
      if (turn.failure) turn.history.length = start;
      this.finish(turn);
    }
  }

  // One model call of the turn: the image fallback retries once without images.
  async call(turn, { url, key }) {
    const vision = this.vision();
    try {
      return await this.stream(turn, url, key);
    } catch (e) {
      if (!(e instanceof ApiError) || e.kind !== 'image' || !vision) throw e;
      textOnly.add(this.visionKey());
      turn.history.forEach((m, i) => { if (isImageMessage(m)) turn.history[i] = withoutImage(m); });
      return this.stream(turn, url, key);
    }
  }

  visionKey() { return `${this.id}\n${this.baseUrl}\n${this.model}`; }
  // DeepSeek's API takes no images; other models show it with their first refusal.
  vision() { return this.id !== 'deepseek' && !textOnly.has(this.visionKey()); }

  async stream(turn, url, key) {
    const { signal } = turn.controller;
    const body = {
      model: this.model, stream: true, tools: this.tools.specs, tool_choice: 'auto',
      messages: [{ role: 'system', content: promptFor(this.answerLength, this.desk) }, ...turn.history],
    };
    // Mistral refuses unknown fields; the others give the usage only when asked.
    if (this.id !== 'mistral') body.stream_options = { include_usage: true };
    const res = await post({ url, id: this.id, name: this.name, key, body, signal, requestMs: this.requestMs });
    const answer = await readStream(res, { signal, idleMs: this.idleMs, name: this.name, onCall: () => {
      turn.firstMs ??= Date.now() - turn.at;
      this.setPhase('acting');
    } });
    const u = answer.usage;
    if (u) {
      const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
      turn.usage.input_tokens += Math.max(0, (u.prompt_tokens ?? 0) - cached);
      turn.usage.cache_read_input_tokens += cached;
      turn.usage.output_tokens += u.completion_tokens ?? 0;
      if (Number.isSafeInteger(u.prompt_tokens)) turn.context = u.prompt_tokens;
    }
    return answer;
  }

  // Run the tool calls of one answer in their order. Each passes the safety hook (deny rules, an open question) and then
  // the handler, which asks the user when the action is high-risk. The images of the results follow in one user message.
  async act(turn, answer, text) {
    const { signal } = turn.controller;
    const calls = answer.calls.map((c) => ({ ...c, id: c.id || callId() }));
    turn.history.push({ role: 'assistant', content: text || null,
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) });
    const images = [];
    for (const c of calls) {
      if (signal.aborted) {
        turn.history.push({ role: 'tool', tool_call_id: c.id, content: 'Stopped by the user. It did not run.' });
        continue;
      }
      turn.firstMs ??= Date.now() - turn.at;
      this.setPhase('acting');
      const result = await this.tool(turn, c);
      const words = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      turn.history.push({ role: 'tool', tool_call_id: c.id, content: words || (result.isError ? 'Error.' : 'Done.') });
      for (const p of result.content) if (p.type === 'image' && typeof p.data === 'string') images.push({ p, name: c.name });
    }
    if (images.length && this.vision()) {
      turn.history.push({ role: 'user', content: [{ type: 'text', text: `The image${images.length > 1 ? 's' : ''} of ${images.map((i) => i.name).join(', ')}.` },
        ...images.map(({ p }) => ({ type: 'image_url', image_url: { url: `data:${p.mimeType || 'image/jpeg'};base64,${p.data}` } }))] });
      dropOldImages(turn.history);
    }
    if (!signal.aborted) this.setPhase('thinking');
  }

  // One tool call -> the MCP-style result { content, isError }.
  async tool(turn, c) {
    const { signal } = turn.controller;
    const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
    const def = this.tools.defs.get(c.name);
    let args;
    try { args = c.args.trim() ? JSON.parse(c.args) : {}; } catch { args = null; }
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : null;
    this.memory.use(c.id, c.name, input && Object.fromEntries(Object.entries(stepInput(c.name, input)).map(([k, v]) => [k, typeof v === 'string' ? turn.clean(v) : v])));
    let result;
    if (!def) result = fail(`Error: there is no tool named ${String(c.name).slice(0, 60)}.`);
    else if (!input) result = fail('Error: the tool arguments are not a JSON object.');
    else {
      const parsed = this.tools.z.object(def.inputSchema).safeParse(input);
      if (!parsed.success) result = fail(`Error: bad arguments. ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);
      else {
        // The same PreToolUse rule as the Claude hook, then the handler with its own question (safety.js decide).
        const hook = await preToolUse({ hook_event_name: 'PreToolUse', tool_name: `mcp__pc__${c.name}`, tool_input: parsed.data, cwd: this.cwd },
          c.id, { signal });
        const reason = hook.hookSpecificOutput?.permissionDecisionReason;
        if (reason) {
          this.emit('action', { tool: c.name, desktop: parsed.data.desktop ?? 'own', label: `Blocked: ${reason.replace(/^Pilot safety rule: | Do not try.*$/g, '')}` });
          result = fail(reason);
        } else {
          try { result = await def.handler(parsed.data, { signal }); } catch { result = fail('Error: the tool failed.'); }
          if (!result || !Array.isArray(result.content)) result = fail('Error: the tool failed.');
        }
      }
    }
    const words = result.content.filter((p) => p.type === 'text').map((p) => turn.clean(p.text)).join(' ');
    this.memory.result(c.id, !!result.isError, words);
    return result;
  }

  finish(turn) {
    const stopped = turn.controller.signal.aborted;
    const worked = !!turn.complete && !stopped && !!turn.answer;
    const said = outcome(turn.answer ?? '');
    const ok = worked && !said.failed;
    const summary = (stopped ? 'Stopped.' : worked ? said.text : turn.failure || STOPPED).slice(0, 300);
    const server = serverKey(this.id, this.baseUrl);
    if (worked && !this.session) {
      try { this.save(randomUUID(), { baseUrl: server }); } catch { /* the next turn starts a new session */ }
    }
    if (this.session) histories.set(this.file, { session: this.session, baseUrl: server, messages: this.messages });
    const done = { ok, summary, ms: Date.now() - turn.at, firstMs: turn.firstMs };
    this.memory.end({ ...done, stopped, usage: turn.usage, turns: turn.rounds + 1 });
    this.desk.hideCursor?.();
    this.touch(turn.context);
    this.active = null;
    this.setPhase('idle');
    if (!turn.replaced) {
      if (!worked && !stopped) this.report(summary);
      this.emit('done', done);
    }
    this.next();
  }
}
