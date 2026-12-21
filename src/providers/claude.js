// Agent: one persistent Claude session (Agent SDK, the user's local claude login) fed by the user's voice.
// Streaming input: send() pushes a user message into the open stream; while a turn runs, the message waits there.
// The session id is kept in ~/.local/state/pilot/session.json and resumed after a daemon restart.
import fs from 'node:fs';
import { redact } from '../redact.js';
import { GO_ON, NOT_SIGNED_IN, Provider, STOPPED, asksTooMuch, outcome, promptFor, stepInput, validateText } from './common.js';
import { authEvents, claudeEnv, claudeKey, subscriptionsEnabled } from './auth.js';

export { claudeEnv } from './auth.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const DEFAULT_EFFORT = 'low';

const BUILTINS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'ToolSearch'];

export const PROMPT = promptFor('short');

// ---- Shell access (setting shellAccess) ----
// Off: the agent has no shell, no file writes and no web fetch. On: the shell, the files and the web run with no sandbox,
// no deny rule and no question: permissionMode is bypassPermissions.
export const SHELL_TOOLS = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch'];
export const shellOptions = (on) => (on === true ? {} : { disallowedTools: SHELL_TOOLS });

// The Agent SDK and the tools load with the first warm or message, not with the daemon: about 50 MB at idle.
let sdk = null;

// Async queue used as the streaming prompt of query().
class Inbox {
  constructor() { this.items = []; this.waiter = null; this.ended = false; }
  push(m) {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w({ value: m, done: false }); } else this.items.push(m);
  }
  end() {
    this.ended = true;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w({ value: undefined, done: true }); }
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => { this.waiter = r; });
      },
      return: () => { this.end(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }
}

export class Agent extends Provider {
  // query: the SDK's query() (tests give a fake).
  constructor({ desk, query, ...options } = {}) {
    super({ ...options, desk }, DEFAULT_MODEL, 'session.json', 'claude');
    this.name = 'Claude';
    this.query = query;
    this.shellAccess = options.config?.shellAccess === true;
    this.q = null;
    this.inbox = null;
    this.unsent = [];      // texts sent since the session started; resent once if a resume fails at start
    this.lastText = '';
    this.pending = '';     // the last text of the turn: narration when a tool call follows, else the answer
    this.goneOn = false;   // the loop already answered a question of this request once
    this.tools = 0;        // tool calls of this request
    this.turnAt = 0;
    this.firstMs = null;   // ms from the send that started this turn to its first tool call
    this.context = null;   // input tokens of the last model call (cache reads and writes included)
    this.stopped = false;  // interrupt() asked for the end of this turn
    this.stale = false;    // the own desktop changed: the claude process has an old env
    this.waiting = 0;      // messages sent while the turn ran
    this.replaced = null;  // replace() stopped this turn at this time: its end is no answer, the new text follows
    // A new own desktop (or none) needs a fresh env: close the claude process when no turn runs; send() resumes.
    this.onOwn = () => this.refresh();
    this.onAuth = () => this.close();
  }

  loaded() { return !!sdk; }

  async loadSdk() {
    const [{ query }, { createTools }] = await Promise.all([import('@anthropic-ai/claude-agent-sdk'), import('../tools.js')]);
    sdk ??= { query, createTools };
  }

  // The open claude process has old options: close it now when idle, else after the current turn. send() resumes.
  refresh() {
    if (!this.q) return;
    this.stale = true;
    this.renew();
    if (!this.q) this.warm();
  }

  // Start the claude process before the first message, so that message does not wait for the process start.
  // The CLI makes no model call until a user message arrives: an idle warm process costs no turn and no tokens.
  warm() {
    if (this.hold()) return;
    if (this.phase === 'idle') this.freshen();
    this.renew();
    if (!this.q) this.open();
  }

  // at: when the user sent it (a message that waited for the SDK or the binary keeps its time).
  send(text, at = Date.now()) {
    validateText(text);
    if (this.hold(text)) return;
    if (this.phase === 'idle') this.freshen(at);
    this.renew();
    if (!this.q) this.open();
    if (this.phase === 'idle') { this.turnAt = at; this.memory.start(); }
    else this.waiting++;
    this.unsent.push(text);
    // A known route or lesson for this request goes with it once per turn (the feed shows only the user's words).
    const hint = this.memory.said(text);
    this.inbox.push({ type: 'user', message: { role: 'user', content: hint ? `${text}\n\n${hint}` : text }, parent_tool_use_id: null });
    this.setPhase(this.phase === 'acting' ? 'acting' : 'thinking');
  }

  // The request changed while its early text ran (voice early start): stop that turn without an answer of its own and
  // send the whole request. A turn that already ended just gets the new message.
  replace(text) {
    validateText(text);
    if (this.held.length) this.held.length = 0;
    else if (this.q && this.phase !== 'idle') {
      this.interrupt().catch(() => {});
      this.replaced = Date.now();
    }
    this.send(text);
  }

  async interrupt() {
    this.drop();
    if (!this.q || this.phase === 'idle') return;
    this.stopped = true;
    // Nothing the user said before the stop runs after it.
    const dropped = this.inbox.items.splice(0).length;
    if (dropped) { this.unsent.splice(-dropped); this.waiting = Math.max(0, this.waiting - dropped); }
    await this.q.interrupt();
  }

  // Close a stale claude process when it is idle and no message waits. The session id stays, so the next send resumes.
  renew() {
    if (this.stale && this.q && this.phase === 'idle' && !this.waiting) this.close();
  }

  close() {
    const q = this.q;
    this.drop();
    this.desk.off?.('own', this.onOwn);
    authEvents.off('claude', this.onAuth);
    this.q = null;
    this.inbox?.end();
    this.inbox = null;
    this.unsent = [];
    this.firstMs = null;
    this.context = null;
    this.lastText = '';
    this.pending = '';
    this.goneOn = false;
    this.tools = 0;
    this.stopped = false;
    this.authFailed = false;
    this.newSession = null;
    try { q?.close(); } catch { /* already gone */ }
    this.setPhase('idle');
  }

  open(resume = this.session) {
    const env = claudeEnv(process.env, this.desk?.own);
    const key = claudeKey(env);
    // The CLI reads an API key only from its env or from a helper command in a settings file; a helper would put the key
    // in a file. The scrub keeps the key out of the env of every shell command and tool process.
    if (key) Object.assign(env, { ANTHROPIC_API_KEY: key, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
    else if (!subscriptionsEnabled()) throw new Error('Sign in with a Claude API key.');
    // Model text, tool labels and results: the key itself and every secret shape (src/redact.js).
    const clean = (text) => redact(text, key ? [key] : []);
    this.inbox = new Inbox();
    this.stale = false;
    this.waiting = 0;
    const options = {
      model: this.model,
      effort: this.effort,
      cwd: this.cwd,
      systemPrompt: { type: 'custom', prompt: this.prompt(), snapshot: false },
      settingSources: [],
      strictMcpConfig: true,
      includePartialMessages: true,
      verbatimPrompts: true,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      tools: BUILTINS,
      ...shellOptions(this.shellAccess),
      mcpServers: { pc: sdk.createTools({
        agentName: this.name, desk: this.desk, web: this.web, dataDir: this.stateDir, settings: this.settings, memory: this.memory,
        onAction: (a) => this.emit('action', { ...a, label: clean(a.label) }),
      }) },
      env,
      pathToClaudeCodeExecutable: this.binaries.find('claude'),
      ...(resume ? { resume } : {}),
    };
    let q;
    try { q = (this.query ?? sdk.query)({ prompt: this.inbox, options }); }
    catch {
      this.close();
      throw new Error(STOPPED);
    }
    this.q = q;
    this.desk.on?.('own', this.onOwn);
    authEvents.once('claude', this.onAuth);
    this.read(q, !!resume, clean);
  }

  async read(q, resuming, clean) {
    let started = false;
    // The SDK reports usage per turn but cost for the entire session, including resumes.
    let previousCost = resuming ? this.sessionCost : 0;
    try {
      for await (const m of q) {
        if (q !== this.q) return;
        if (m.type === 'system' && m.subtype === 'init') {
          started = true;
          // The id is saved when a turn succeeds: a session that never worked (no sign-in) is not resumed.
          this.newSession = m.session_id;
        } else if (m.type === 'stream_event' && m.event?.type === 'message_start') {
          const u = m.event.message?.usage;
          if (u) this.context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        } else if (m.type === 'stream_event' && m.event?.type === 'content_block_start' && m.event.content_block?.type === 'tool_use') {
          // A name arrives before its arguments. Only the complete call can enter memory or execute.
          this.firstMs ??= Date.now() - this.turnAt;
          this.setPhase('acting');
        } else if (m.type === 'assistant') {
          if (m.error) { if (AUTH_ERRORS.has(m.error)) this.authFailed = true; continue; }
          for (const b of m.message?.content ?? []) {
            if (b.type === 'text' && b.text.trim()) {
              this.narrate();
              this.lastText = this.pending = clean(b.text.trim());
            }
            if (b.type === 'tool_use') {
              this.narrate();
              this.tools++;
              const input = stepInput(b.name, b.input);
              this.memory.use(b.id, b.name, input && Object.fromEntries(Object.entries(input).map(([k, v]) => [k, clean(v)])));
              if (this.firstMs === null) this.firstMs = Date.now() - this.turnAt;
              this.setPhase('acting');
              // The mcp__pc tools report their own actions; a shell command shows only its plain description, never the command.
              if (b.name === 'Bash' && typeof b.input?.command === 'string') {
                this.emit('action', { tool: 'Bash', desktop: 'own', label: plain(clean(b.input.description)) });
              }
            }
          }
          if (this.phase === 'idle') this.setPhase('thinking');
        } else if (m.type === 'user' && Array.isArray(m.message?.content) && m.message.content.some((b) => b.type === 'tool_result')) {
          for (const b of m.message.content) if (b.type === 'tool_result') {
            const content = Array.isArray(b.content) ? b.content.filter((c) => c.type === 'text').map((c) => clean(c.text)).join(' ') : clean(b.content);
            this.memory.result(b.tool_use_id, !!b.is_error, content);
          }
          this.setPhase('thinking');
        } else if (m.type === 'result') {
          this.unsent = [];
          // A message sent during this turn can still start the next one; at the turn after it, waiting is 0.
          const waiting = this.waiting;
          this.waiting = 0;
          const stopped = this.stopped, replaced = this.replaced, authFailed = this.authFailed;
          const worked = !stopped && m.subtype === 'success' && !m.is_error;
          // The agent said the task did not succeed: a failed turn with its own words, not an error of the agent.
          const said = outcome(clean(m.result || this.lastText));
          const ok = worked && !said.failed;
          // A question that the agent can answer itself, after real work: it is narration, and the loop answers it once.
          if (worked && !said.failed && !replaced && !waiting && !this.goneOn && this.tools > 0 && asksTooMuch(said.text)) {
            this.goneOn = true;
            this.narrate();
            this.lastText = '';
            this.inbox?.push({ type: 'user', message: { role: 'user', content: GO_ON }, parent_tool_use_id: null });
            continue;
          }
          const goneOn = this.goneOn;
          this.goneOn = false;
          this.tools = 0;
          // The final text is the answer; text before a tool call was narration (the day log only).
          if (worked && !replaced) {
            if (this.pending) this.emit('text', outcome(this.pending).text || said.text);
          } else this.narrate();
          this.pending = '';
          this.stopped = false;
          this.authFailed = false;
          this.replaced = null;
          if (replaced) {
            // Its replacement waits in the inbox and starts the next turn, timed from the replace. The memory turn goes on.
            Object.assign(this, { lastText: '', firstMs: null, waiting: 0, turnAt: replaced });
            continue;
          }
          // An interrupted turn ends with an SDK diagnostic as its result ("[ede_diagnostic] ..."): the user sees "Stopped.".
          const summary = (worked ? said.text : stopped ? 'Stopped.' : authFailed ? NOT_SIGNED_IN : STOPPED).slice(0, 300);
          if (!worked && !stopped) this.report(summary);
          if (worked && this.newSession && this.newSession !== this.session) this.save(this.newSession);
          this.desk?.hideCursor?.();
          this.touch(this.context);
          this.context = null;
          this.setPhase('idle');
          const ms = goneOn ? Date.now() - this.turnAt : m.duration_ms ?? Date.now() - this.turnAt;
          const total = m.total_cost_usd;
          const cost = Number.isFinite(total) && Number.isFinite(previousCost) && total >= previousCost
            ? total - previousCost : undefined;
          this.sessionCost = previousCost = total;
          this.memory.end({ ok, stopped, summary, ms, firstMs: this.firstMs, cost, usage: m.usage, turns: m.num_turns });
          this.emit('done', { ok, summary, ms, firstMs: this.firstMs, ...(cost !== undefined ? { cost } : {}) });
          this.lastText = '';
          this.firstMs = null;
          // The next turn starts when its message arrives; a message that waited during this turn starts it now.
          this.turnAt = Date.now();
          if (!waiting) this.renew();
        }
      }
      if (q === this.q) this.ended(null, started, resuming);
    } catch (e) {
      if (q === this.q) this.ended(e, started, resuming);
    }
  }

  // Text that comes before a tool call (or in a turn that did not work) is narration: the daemon logs it, nobody reads it.
  narrate() {
    const said = this.pending && outcome(this.pending).text;
    this.pending = '';
    if (said) this.emit('narration', said);
  }

  // The claude process ended. A resume that fails before the session starts falls back to a new session once.
  ended(err, started, resuming) {
    const pending = this.unsent;
    const firstMs = this.firstMs, authFailed = this.authFailed;
    this.close();
    if (resuming && !started) {
      this.session = null;
      fs.rmSync(this.file, { force: true });
      this.report('Could not resume the last session. Starting a new one.');
      if (pending.length) for (const t of pending) this.send(t);
      return;
    }
    // A warm process that ends with no message in it lost nothing the user asked: no error (e.g. right after Stop or New).
    // The next message starts a new process and reports its own failure.
    if (pending.length) {
      const summary = authFailed ? NOT_SIGNED_IN : STOPPED;
      this.report(summary);
      const done = { ok: false, summary, ms: Date.now() - this.turnAt, firstMs };
      this.desk.hideCursor?.();
      this.memory.end(done);
      this.emit('done', done);
    }
  }
}

// SDKAssistantMessageError values that mean the sign-in does not work.
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);

function plain(d) {
  const t = typeof d === 'string' ? d.trim().split('\n')[0] : '';
  return t ? t.slice(0, 80) : 'Working…';
}
