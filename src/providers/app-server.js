// The SDK's exec client spawns a CLI per message. Keep its bundled app-server
// on private stdio instead, and expose the same streamed thread events.
import { spawn } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { STOPPED } from './common.js';
import { TOOL_TIMEOUT_MS } from './bridge.js';

const itemTypes = {
  agentMessage: 'agent_message', mcpToolCall: 'mcp_tool_call', commandExecution: 'command_execution',
  fileChange: 'file_change', webSearch: 'web_search', dynamicToolCall: 'mcp_tool_call',
};

export class AppServer extends EventEmitter {
  // binary: the native Codex CLI (src/agent-binary.js).
  constructor({ binary, env, config, legacy }) {
    super();
    const { PILOT_MCP_PIPE, ...serverEnv } = env;
    const { mcp_servers: { pc }, ...settings } = config;
    this.config = legacy ? config : settings;
    if (!legacy) {
      this.pc = new Client({ name: 'pilot', version: '1.0.0' });
      this.transport = new StdioClientTransport({ ...pc, env: { ...pc.env, PILOT_MCP_PIPE }, stderr: 'ignore' });
    }
    this.pending = new Map();
    this.seq = 0;
    this.child = spawn(binary, ['app-server', '--stdio'], {
      env: legacy ? env : serverEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.exited = new Promise((resolve) => this.child.once('close', resolve));
    const close = () => this.close();
    if (this.pc) this.pc.onclose = close;
    this.child.once('error', close).once('exit', close);
    this.child.stdin.on('error', close);
    this.child.stdout.on('error', close);
    const lines = createInterface({ input: this.child.stdout });
    lines.once('close', close);
    lines.on('line', (line) => {
      try { this.receive(JSON.parse(line)); }
      catch { close(); }
    });
  }

  close() {
    if (this.closed) return this.exited;
    this.closed = true;
    this.pc?.close().catch(() => {});
    this.child.stdin.end();
    this.child.kill();
    for (const request of this.pending.values()) request.reject(new Error(STOPPED));
    this.pending.clear();
    this.emit('close');
    return this.exited;
  }

  write(message) {
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error(STOPPED));
    const id = ++this.seq;
    const timer = setTimeout(() => this.close(), 30000);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    }).finally(() => clearTimeout(timer));
  }

  receive({ id, method, params, result, error }) {
    if (id == null) {
      this.emit('notification', method, params);
    } else if (method === 'item/tool/call' && this.pc && this.turnId && params.namespace === 'pc' &&
      params.threadId === this.id && params.turnId === this.turnId) {
      this.call(params).then((result) => {
        if (!this.closed) this.write({ id, result });
      }).catch(() => this.close());
    } else if (method) {
      // Never grant server-initiated permission or input requests.
      this.write({ id, error: { code: -32601, message: 'Unsupported request.' } });
    } else {
      const request = this.pending.get(id);
      this.pending.delete(id);
      if (error) request?.reject(new Error(STOPPED));
      else request?.resolve(result);
    }
  }

  async call({ tool, arguments: args }) {
    // The MCP client's own limit is 60 s: too short for a tool that waits for the user's answer.
    const { content, isError } = await this.pc.callTool({ name: tool, arguments: args }, undefined, { timeout: TOOL_TIMEOUT_MS });
    const contentItems = content.map((c) => c.type === 'image'
      ? { type: 'inputImage', imageUrl: `data:${c.mimeType};base64,${c.data}` }
      : { type: 'inputText', text: c.text });
    return { contentItems, success: !isError };
  }

  startThread(options) {
    return this.resumeThread(null, options);
  }

  async resumeThread(threadId, options) {
    await Promise.all([
      this.request('initialize', { clientInfo: { name: 'pilot', version: '1.0.0' }, capabilities: { experimentalApi: true } }),
      this.pc?.connect(this.transport),
    ]);
    this.write({ method: 'initialized' });
    const { developer_instructions, ...config } = this.config;
    // A native MCP registration incurs a model search on first use of each tool.
    // Register the same validated stdio tools as thread functions, once per new thread.
    const params = threadId ? { threadId, excludeTurns: true } : { dynamicTools: await this.tools() };
    const { thread, sandbox } = await this.request(threadId ? 'thread/resume' : 'thread/start', {
      ...params,
      model: options.model, cwd: options.workingDirectory, approvalPolicy: options.approvalPolicy,
      sandbox: options.sandboxMode, baseInstructions: developer_instructions,
      config: { ...config, web_search: options.webSearchMode, model_reasoning_effort: options.modelReasoningEffort },
    });
    if (sandbox.type !== 'readOnly' || sandbox.networkAccess !== options.networkAccessEnabled) throw new Error(STOPPED);
    this.id = thread.id;
    this.effort = options.modelReasoningEffort;
    return this;
  }

  async tools() {
    const { tools } = await this.pc.listTools();
    const functions = tools.map(({ name, description, inputSchema, _meta }) => ({
      type: 'function', name, description, inputSchema, deferLoading: !_meta?.['anthropic/alwaysLoad'],
    }));
    return [{ type: 'namespace', name: 'pc', description: 'Pilot desktop and browser', tools: functions }];
  }

  runStreamed(input, { signal }) {
    return { events: this.stream(input, signal) };
  }

  async *stream(text, signal) {
    const threadId = this.id;
    const events = on(this, 'notification', { signal, close: ['close'] });
    try {
      const { turn } = await this.request('turn/start', {
        threadId, input: [{ type: 'text', text }], effort: this.effort,
      });
      this.turnId = turn.id;
      yield { type: 'thread.started', thread_id: threadId };
      let usage, context = null;
      for await (const [method, p] of events) {
        if (p?.threadId !== threadId || (p.turnId && p.turnId !== turn.id)) continue;
        if (method === 'item/started' || method === 'item/completed') {
          const type = itemTypes[p.item.type];
          if (!type) continue;
          const item = { ...p.item, type };
          if (p.item.type === 'dynamicToolCall') {
            const content = item.contentItems?.filter((c) => c.type === 'inputText').map((c) => ({ type: 'text', text: c.text }));
            item.result = { isError: item.success === false, content };
          }
          yield { type: method === 'item/started' ? 'item.started' : 'item.completed', item };
        } else if (method === 'thread/tokenUsage/updated') {
          // total includes earlier turns. Each model response contributes its own last.
          const u = p.tokenUsage.last;
          usage ??= { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 };
          usage.input_tokens += u.inputTokens;
          usage.cached_input_tokens += u.cachedInputTokens;
          usage.cache_write_input_tokens += u.cacheWriteInputTokens ?? 0;
          usage.output_tokens += u.outputTokens;
          // Codex input tokens include the cached ones: the size of this model call.
          context = u.inputTokens;
        } else if (method === 'turn/completed' && p.turn.id === turn.id) {
          yield { type: p.turn.status === 'completed' ? 'turn.completed' : 'turn.failed', usage, context };
          return;
        }
      }
    } finally { this.turnId = null; await events.return(); }
  }
}
