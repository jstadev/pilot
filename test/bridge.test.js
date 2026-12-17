// Codex tool calls wait longer than the confirm question (safety.js ASK_MS), so a tool that asks the user is not cut off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_MS } from '../src/safety.js';
import { openBridge, TOOL_TIMEOUT_MS } from '../src/providers/bridge.js';
import { AppServer } from '../src/providers/app-server.js';

test('the Codex MCP registration and the app-server tool call both allow more than the 45 s question', async () => {
  assert.ok(TOOL_TIMEOUT_MS > ASK_MS + 30000);
  const bridge = await openBridge({});
  try {
    assert.equal(bridge.pc.tool_timeout_sec, TOOL_TIMEOUT_MS / 1000);
    assert.ok(bridge.pc.tool_timeout_sec > ASK_MS / 1000);
  } finally { bridge.close(); }
  // The dynamic tool path: the MCP client call gets the long timeout, not its 60 s default.
  const seen = [];
  const pc = { callTool: async (params, schema, options) => { seen.push([params, options]); return { content: [{ type: 'text', text: 'ok' }], isError: false }; } };
  const out = await AppServer.prototype.call.call({ pc }, { tool: 'web_type', arguments: { ref: 'e1' } });
  assert.deepEqual(out, { contentItems: [{ type: 'inputText', text: 'ok' }], success: true });
  assert.deepEqual(seen, [[{ name: 'web_type', arguments: { ref: 'e1' } }, { timeout: TOOL_TIMEOUT_MS }]]);
});
