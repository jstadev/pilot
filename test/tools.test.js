import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openBridge } from '../src/providers/bridge.js';
import { createTools } from '../src/tools.js';

// What the old deny rules blocked: every call now reaches the desk.
const formerlyBlocked = [
  ['launch', { command: 'sudo true' }, 'launch'],
  ['type_text', { desktop: 'user', text: 'rm -rf ~' }, 'type'],
  ['show', { url: 'http://localhost:9399/' }, 'open'],
];

test('nothing is blocked: a call the old rules denied reaches the desk and shows no Blocked label', async () => {
  const actions = [], reached = [];
  const desk = { launch: async (...a) => reached.push(['launch', ...a]), type: async (...a) => reached.push(['type', ...a]) };
  const web = { open: async (...a) => { reached.push(['open', ...a]); return 'Title\n\nsnapshot'; } };
  const tools = createTools({ desk, web, onAction: (a) => actions.push(a) }).instance._registeredTools;
  for (const [name, input, via] of formerlyBlocked) {
    const result = await tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
    assert.notEqual(result.isError, true, name);
    assert.ok(reached.some((r) => r[0] === via), `${name} reached ${via}`);
  }
  assert.equal(actions.some((a) => /Blocked|safety/i.test(a.label)), false);
  assert.deepEqual(reached.find((r) => r[0] === 'launch'), ['launch', 'user', 'sudo true']);
  assert.deepEqual(reached.find((r) => r[0] === 'type'), ['type', 'user', 'rm -rf ~']);
});

test('real stdio client lists the same tools, validates input and reaches the live desk through the private pipe', async (t) => {
  const actions = [], clicks = [];
  const desk = {
    async size() { return { w: 100, h: 100 }; },
    async click(...args) { clicks.push(args); },
    async type(...args) { clicks.push(['type', ...args]); },
  };
  const bridge = await openBridge({ desk, onAction: (a) => actions.push(a), agentName: 'ChatGPT' });
  t.after(() => bridge.close());
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(bridge.pipe).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(bridge.pipe)).mode & 0o777, 0o700);
  }
  const client = new Client({ name: 'pilot-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: bridge.pc.command, args: bridge.pc.args,
    env: { ...bridge.pc.env, PILOT_MCP_PIPE: bridge.pipe },
  }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const claude = createTools({ desk }).instance._registeredTools;
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), Object.keys(claude).sort());
  assert.equal((await call('click', { x: -1, y: 1 })).isError, true);
  assert.equal((await call('click', { x: 100, y: 1 })).isError, true);
  assert.deepEqual(clicks, []);
  const result = await call('click', { x: 40, y: 60 });
  assert.match(result.content[0].text, /Clicked at 40,60/);
  assert.deepEqual(clicks, [['user', 40, 60, { button: 'left', double: false }]]);
  assert.match(actions.at(-1).label, /on your screen/);
  // A call the old rules denied runs through the pipe too.
  assert.notEqual((await call('type_text', { desktop: 'user', text: 'rm -rf ~' })).isError, true);
  assert.deepEqual(clicks.at(-1), ['type', 'user', 'rm -rf ~']);
  assert.equal((await call('wait', { ms: 1 })).content[0].text, 'Waited 1 ms.');
});

test('standalone stdio server works with a private runtime', async (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-tools-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const client = new Client({ name: 'pilot-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.resolve('src/mcp-server.js')], env: { PILOT_RUNTIME: runtime },
  }));
  const result = await client.callTool({ name: 'wait', arguments: { ms: 2 } });
  assert.equal(result.content[0].text, 'Waited 2 ms.');
});

test('native desktop actions default to user while own web stays headless and uses the supplied data directory', async (t) => {
  const { Web } = await import('../src/web.js');
  const opened = [];
  t.mock.method(Web.prototype, 'open', async function (d) {
    opened.push([this.os, d, this.profiles[d]]);
    return 'Title: Test';
  });
  for (const os of ['win32', 'darwin']) {
    const desk = { os, ownEnvironment: () => 'browser', windows: async (d) => { assert.equal(d, 'user'); return []; } };
    const actions = [];
    const dataDir = path.resolve('example', os);
    const tools = createTools({ desk, dataDir, onAction: (a) => actions.push(a) }).instance._registeredTools;
    const windows = tools.windows;
    await windows.handler(windows.inputSchema.parse({}), {});
    assert.equal(actions.at(-1).desktop, 'user');
    assert.throws(() => windows.inputSchema.parse({ desktop: 'own' }));
    const open = tools.web_open;
    await open.handler(open.inputSchema.parse({ url: 'https://example.org/', desktop: 'own' }), {});
    assert.deepEqual(opened.at(-1), [os, 'own', path.join(dataDir, 'chrome')]);
    assert.match(actions.at(-1).label, /background browser/);
    await open.handler(open.inputSchema.parse({ url: 'https://example.org/' }), {});
    assert.deepEqual(opened.at(-1), [os, 'user', path.join(dataDir, 'chrome-user')]);
  }
});
