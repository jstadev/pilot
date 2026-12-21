import { GO_ON, Provider, STOPPED, asksTooMuch, browserOnly, outcome, stepInput, validateText } from './common.js';
import { agentEnv, authEvents, loginStatus, subscriptionsEnabled } from './auth.js';

export class Agent extends Provider {
  // createClient: tests give a fake; the default loads the app-server client on the first connect (idle memory).
  constructor({ createClient, ...options } = {}) {
    super(options, 'default', 'codex-session.json', 'codex');
    this.name = 'ChatGPT';
    this.createClient = createClient;
    this.queue = [];
    this.active = null;
    this.onOwn = () => this.refresh();
    this.onAuth = () => this.close();
  }

  warm() {
    if (this.hold()) return this.fetching.then(() => this.connection?.ready ?? null);
    if (!this.active && !this.queue.length) this.freshen();
    // A warm start carries no message, so its failure is no error for the user (e.g. right after Stop or New). A message
    // connects again in run() and its turn reports the failure.
    return this.connect().catch(() => null);
  }

  connect() {
    if (this.connection) return this.connection.ready;
    const c = { stale: false };
    this.connection = c;
    authEvents.once('codex', this.onAuth);
    this.desk.on?.('own', this.onOwn);
    c.ready = this.open(c).catch(() => {
      const cancelled = c.cancelled;
      this.disconnect(c);
      throw Object.assign(new Error(c.failure || STOPPED), { cancelled });
    });
    return c.ready;
  }

  async open(c) {
    const { model, effort, cwd } = this, instructions = this.prompt();
    if (!subscriptionsEnabled() && (await loginStatus('codex')).method !== 'apiKey') {
      c.failure = 'Sign in with a ChatGPT API key.';
      throw new Error(c.failure);
    }
    if (c !== this.connection) throw new Error(STOPPED);
    const [{ openBridge }, create] = await Promise.all([import('./bridge.js'),
      this.createClient ?? import('./app-server.js').then(({ AppServer }) => (o) => new AppServer(o))]);
    if (c !== this.connection) throw new Error(STOPPED);
    const bridge = await openBridge({
      desk: this.desk, web: this.web, dataDir: this.stateDir, agentName: this.name, settings: this.settings, memory: this.memory,
      canRun: () => c === this.connection && !!this.active && !this.active.controller.signal.aborted,
      onAction: (action) => {
        const turn = this.active;
        if (c !== this.connection || !turn || turn.controller.signal.aborted) return;
        this.acting(turn);
        turn.actions.push(action.tool);
        this.emit('action', action);
      },
    });
    if (c !== this.connection) {
      bridge.close();
      throw new Error(STOPPED);
    }
    c.bridge = bridge;
    c.client = create({
      binary: this.binaries.find('codex'),
      // Older SDK threads predate persisted dynamic tools and still need the original MCP registration.
      legacy: !!this.session && !this.saved?.dynamicTools,
      env: { ...agentEnv(process.env, this.desk.own), PILOT_MCP_PIPE: bridge.pipe },
      config: {
        developer_instructions: instructions,
        features: {
          shell_tool: false, unified_exec: false, hooks: false, multi_agent: false,
          apps: false, plugins: false, goals: false, skip_host_skill_discovery: true,
        },
        mcp_servers: { pc: bridge.pc },
      },
    });
    c.client.once?.('close', () => this.disconnect(c));
    const options = {
      workingDirectory: cwd, ...(model === 'default' ? {} : { model }),
      modelReasoningEffort: effort, sandboxMode: 'read-only', approvalPolicy: 'never',
      networkAccessEnabled: false, webSearchMode: 'disabled',
    };
    return this.session ? c.client.resumeThread(this.session, options) : c.client.startThread(options);
  }

  refresh() {
    if (!this.connection) return;
    if (this.active) this.connection.stale = true;
    else {
      this.disconnect(this.connection);
      this.warm();
    }
  }

  disconnect(c) {
    if (!c || c !== this.connection) return;
    c.cancelled = true;
    this.connection = null;
    this.desk.off?.('own', this.onOwn);
    authEvents.off('codex', this.onAuth);
    c.bridge?.close();
    return c.client?.close?.();
  }

  // at: only for a message that waited for the binary: its turn is timed from when the user sent it.
  send(text, at) {
    validateText(text);
    if (this.hold(text)) return;
    // runStreamed takes a single input. Each waiting part resumes the same thread.
    if (!this.active && !this.queue.length) this.freshen();
    this.queue.push({ text, at });
    this.next();
  }

  next() {
    if (this.active || !this.queue.length) return;
    const turn = {
      controller: new AbortController(), at: Date.now(), firstMs: null, answer: '',
      calls: new Set(), actions: [], complete: false, pending: '', tools: 0, goneOn: false,
    };
    this.active = turn;
    const { text, at } = this.queue.shift();
    turn.at = at ?? turn.at;
    this.memory.start();
    const hint = this.memory.said(text);
    this.setPhase('thinking');
    turn.finished = this.run(turn, hint ? text + '\n\n' + hint : text);
  }

  // The request changed while its early text ran (voice early start): stop that turn without an answer of its own and
  // send the whole request.
  replace(text) {
    validateText(text);
    this.held.length = 0;
    this.queue.length = 0;
    const turn = this.active;
    if (turn) {
      turn.replaced = true;
      turn.controller.abort();
      this.disconnect(this.connection);
    }
    this.send(text);
  }

  async interrupt() {
    this.drop();
    this.queue.length = 0;
    const turn = this.active;
    if (!turn) return;
    turn.controller.abort();
    this.disconnect(this.connection);
    await turn.finished;
  }

  close() {
    this.drop();
    this.queue.length = 0;
    const closed = this.disconnect(this.connection);
    if (this.active) {
      this.active.controller.abort();
      this.active = null;
      this.desk.hideCursor?.();
    }
    this.setPhase('idle');
    return closed;
  }

  async run(turn, input) {
    const { signal } = turn.controller;
    try {
      const thread = await this.connect().catch((e) => { turn.failure = e.message; });
      if (!thread || signal.aborted) return;
      for (let message = input; message;) {
        const { events } = await thread.runStreamed(message, { signal });
        for await (const event of events) {
          if (signal.aborted) break;
          // The id is saved when a turn of the thread succeeds (finish): a thread that never worked is not resumed.
          if (event.type === 'thread.started') this.newThread = event.thread_id;
          if (event.type === 'item.started' || event.type === 'item.completed') {
            this.item(turn, event.item, event.type === 'item.completed');
          }
          if (event.type === 'turn.failed' || event.type === 'error') break;
          if (event.type === 'turn.completed') {
            turn.complete = true;
            turn.usage = event.usage;
            turn.context = event.context;
            turn.cost = event.total_cost_usd;
          }
        }
        // A question that the agent can answer itself, after real work: narration. The loop answers it once.
        message = !signal.aborted && turn.complete && !turn.goneOn && turn.tools > 0 && asksTooMuch(outcome(turn.answer).text) ? GO_ON : null;
        if (message) {
          turn.goneOn = true;
          this.narrate(turn);
        }
      }
    } catch {
      // The SDK includes CLI stderr in exceptions. It can contain private data.
      turn.complete = false;
    } finally {
      if (this.active === turn) {
        if (!turn.complete || this.connection?.stale) this.disconnect(this.connection);
        // The last text of a turn that worked is its answer; any other text is narration.
        if (turn.complete && !turn.replaced && !signal.aborted && turn.pending) this.emit('text', outcome(turn.pending).text);
        else this.narrate(turn);
        this.finish(turn);
      }
    }
  }

  // Text before a tool call is narration: the daemon logs it, nobody reads it.
  narrate(turn) {
    const said = turn.pending && outcome(turn.pending).text;
    turn.pending = '';
    if (said) this.emit('narration', said);
  }

  acting(turn) {
    turn.firstMs ??= Date.now() - turn.at;
    this.setPhase('acting');
  }

  item(turn, item, completed) {
    if (item.type === 'agent_message' && completed && item.text?.trim()) {
      const text = item.text.trim();
      this.narrate(turn);
      if (!item.phase || item.phase === 'final_answer') { turn.answer = text; turn.pending = text; }
      else if (outcome(text).text) this.emit('narration', outcome(text).text);
      return;
    }
    // Ignore reasoning and the SDK's outer exec event around MCP calls.
    const mcp = item.type === 'mcp_tool_call';
    if (!mcp && !['command_execution', 'file_change', 'web_search'].includes(item.type)) return;
    const tool = mcp ? item.tool : item.type === 'command_execution' ? 'Bash' : item.type;
    const input = mcp ? item.arguments : item;
    if (!turn.calls.has(item.id)) {
      turn.calls.add(item.id);
      this.narrate(turn);
      turn.tools++;
      this.acting(turn);
      this.memory.use(item.id, tool, stepInput(tool, input));
      if (!mcp) this.emit('action', { tool, desktop: 'own', label: 'Working…' });
    }
    if (!completed) return;
    if (mcp) {
      // Usually the local handler already sent the human label. A rejected
      // request may finish in Codex before it ever reaches the server.
      const index = turn.actions.indexOf(tool);
      if (index >= 0) turn.actions.splice(index, 1);
      else {
        const desktop = input?.desktop ?? (tool.startsWith('web_') || tool === 'show' || browserOnly(this.desk) ? 'user' : 'own');
        this.emit('action', { tool, desktop, label: tool.replaceAll('_', ' ') });
      }
    }
    const failed = item.status === 'failed' || !!item.error || !!item.result?.isError || !!item.result?.is_error;
    this.memory.result(item.id, failed, item.result?.content ?? (failed ? 'Tool failed.' : ''));
    turn.calls.delete(item.id);
    if (!turn.calls.size) this.setPhase('thinking');
  }

  finish(turn) {
    const stopped = turn.controller.signal.aborted;
    const worked = turn.complete && !stopped && !!turn.answer;
    // The agent said the task did not succeed: a failed turn with its own words, not an error of the agent.
    const said = outcome(turn.answer);
    const ok = worked && !said.failed;
    const failure = turn.failure || STOPPED;
    const summary = stopped ? 'Stopped.' : worked ? said.text.slice(0, 300) : failure;
    if (worked && this.newThread && this.newThread !== this.session) {
      try { this.save(this.newThread, { dynamicTools: true }); } catch { /* a bad id: the next turn starts a new thread */ }
    }
    const done = { ok, summary, ms: Date.now() - turn.at, firstMs: turn.firstMs };
    if (typeof turn.cost === 'number') done.cost = turn.cost;
    const usage = turn.usage && { ...turn.usage, cache_read_input_tokens: turn.usage.cached_input_tokens,
      cache_creation_input_tokens: turn.usage.cache_write_input_tokens };
    this.memory.end({ ...done, stopped, usage, turns: 1 });
    this.desk.hideCursor?.();
    this.touch(turn.context);
    this.active = null;
    this.setPhase('idle');
    // A replaced turn has no answer: its replacement is next in the queue.
    if (!turn.replaced) {
      if (!worked && !stopped) this.report(summary);
      this.emit('done', done);
    }
    this.next();
  }
}
