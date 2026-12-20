// Lane v6-free: the agent has no restriction and changes Pilot's own settings with the pilot_settings tool.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createTools, settingsList } from '../src/tools.js';
import * as settingsStore from '../src/settings.js';
import { Agent } from '../src/providers/claude.js';
import { openBridge } from '../src/providers/bridge.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDaemon } from '../src/main.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-free-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The same functions the daemon passes: real validation of src/settings.js, no daemon.
function liveSettings() {
  let values = settingsStore.defaults();
  return {
    values: () => values,
    read: () => ({ values, schema: settingsStore.schema(), options: settingsStore.options(values, null) }),
    set: (key, value) => {
      const next = settingsStore.update(values, key, value, null);
      if (next.error) return next.error;
      values = next.values;
      return null;
    },
  };
}
const handlerOf = (settings, actions = []) => {
  const tools = createTools({ desk: {}, settings, onAction: (a) => actions.push(a) }).instance._registeredTools;
  return { tools, call: async (input) => tools.pilot_settings.handler(await tools.pilot_settings.inputSchema.parseAsync(input), {}) };
};

test('pilot_settings is a tool only when the daemon gives settings', () => {
  assert.equal(createTools({ desk: {} }).instance._registeredTools.pilot_settings, undefined);
  const { tools } = handlerOf(liveSettings());
  assert.match(tools.pilot_settings.description, /popup size, voice, voice speed, language, theme/);
});

test('pilot_settings list: key, value, allowed values or range and help; no device token', async () => {
  const { call } = handlerOf(liveSettings());
  const r = await call({ action: 'list' });
  const rows = r.content[0].text.split('\n').map((l) => l.split('\t'));
  const row = (k) => rows.find((c) => c[0] === k);
  assert.deepEqual(row('popupScale').slice(0, 3), ['popupScale', '1.5', '0.8 to 2, step 0.1']);
  assert.match(row('popupScale')[3], /text of the answer popup/);
  assert.deepEqual(row('theme').slice(0, 2), ['theme', '"system"']);
  assert.match(row('theme')[2], /^one of: system, dark, light$/);
  assert.equal(row('popups')[2], 'true or false');
  assert.equal(row('keys.talk')[0], 'keys.talk');
  assert.equal(row('cloudToken'), undefined);
  assert.equal(rows.every((c) => c.length === 4), true);
  assert.equal(settingsList(liveSettings().read()), r.content[0].text);
});

test('pilot_settings set: the value changes, a number written as text counts as the number', async () => {
  const live = liveSettings(), actions = [];
  const { call } = handlerOf(live, actions);
  const a = await call({ action: 'set', key: 'popupScale', value: 1.7 });
  assert.equal(a.isError, undefined);
  assert.equal(a.content[0].text, 'popupScale is now 1.7.');
  assert.equal(live.values().popupScale, 1.7);
  assert.equal((await call({ action: 'set', key: 'voiceRate', value: '1.2' })).content[0].text, 'voiceRate is now 1.2.');
  assert.equal(live.values().voiceRate, 1.2);
  assert.equal((await call({ action: 'set', key: 'popups', value: 'false' })).isError, undefined);
  assert.equal(live.values().popups, false);
  assert.equal((await call({ action: 'set', key: 'theme', value: 'dark' })).isError, undefined);
  assert.equal(live.values().theme, 'dark');
  assert.equal((await call({ action: 'set', key: 'keys.talk', value: 'super+alt+t' })).isError, undefined);
  assert.equal(live.values().keys.talk, 'SUPER + ALT + T');
  assert.equal(actions.at(-1).label, 'Change a Pilot setting');
});

test('pilot_settings set: a bad key, a bad value, no value and the device token are refused and change nothing', async () => {
  const live = liveSettings();
  const { call, tools } = handlerOf(live);
  const before = JSON.stringify(live.values());
  const bad = [
    [{ action: 'set', key: 'nope', value: 1 }, /There is no setting "nope"/],
    [{ action: 'set', key: 'popupScale', value: 9 }, /popupScale must be a number from 0\.8 to 2\.0/],
    [{ action: 'set', key: 'popupScale', value: 'big' }, /popupScale must be a number/],
    [{ action: 'set', key: 'theme', value: 'purple' }, /theme must be one of/],
    [{ action: 'set', key: 'popups', value: 'maybe' }, /popups must be true or false/],
    [{ action: 'set', key: 'keys.talk', value: 'x' }, /keys\.talk/],
    [{ action: 'set', key: 'popupScale' }, /set needs key and value/],
    [{ action: 'set', value: 1 }, /set needs key and value/],
    [{ action: 'set', key: 'cloudToken', value: 'pc_' + 'a'.repeat(43) }, /secret/],
  ];
  for (const [input, message] of bad) {
    const r = await call(input);
    assert.equal(r.isError, true, JSON.stringify(input));
    assert.match(r.content[0].text, message, JSON.stringify(input));
  }
  assert.equal(JSON.stringify(live.values()), before);
  for (const input of [{ action: 'delete' }, { action: 'set', key: 'x'.repeat(61), value: 1 }, { action: 'set', key: 'a', value: { x: 1 } },
    { action: 'set', key: 'a', value: 'x'.repeat(2001) }, { action: 'set', key: '', value: 1 }]) {
    await assert.rejects(tools.pilot_settings.inputSchema.parseAsync(input), undefined, JSON.stringify(input).slice(0, 60));
  }
});

// The real caller: the daemon passes its settings to the Claude provider, which passes them to the tool server in query().
test('round trip: the tool of the running agent changes the value of the daemon, the file and the settings event', async (t) => {
  const seen = [];
  const query = ({ options }) => {
    seen.push(options);
    const it = (async function* () { /* no messages */ })();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  await new Agent({ stateDir: tmp() }).loadSdk();
  const runtime = path.join(tmp(), 'run'), settingsFile = path.join(tmp(), 'config.json');
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile, bindsFile: null, speech: null, platform: null,
    provider: { createAgent: (o) => new Agent({ ...o, query, binaries: { find: () => '/bin/true' } }) },
    Desk: class { constructor() { this.own = null; } on() {} off() {} close() {} }, Voice: class { constructor() {} on() {} stop() {} close() {} } });
  t.after(() => d.close());
  const sock = net.connect(path.join(runtime, 'ctl.sock'));
  await new Promise((r) => sock.on('connect', r));
  t.after(() => sock.destroy());
  const lines = [];
  sock.setEncoding('utf8').on('data', (c) => lines.push(...c.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  sock.write('{"cmd":"subscribe"}\n{"cmd":"warm"}\n');
  for (let i = 0; i < 100 && !seen.length; i++) await wait(10);
  assert.ok(seen.length, 'the agent opened query()');
  const tools = seen[0].mcpServers.pc.instance._registeredTools;
  const call = async (input) => tools.pilot_settings.handler(await tools.pilot_settings.inputSchema.parseAsync(input), {});
  const settingsEvents = () => lines.filter((l) => l.ev === 'settings');

  const listed = await call({ action: 'list' });
  assert.match(listed.content[0].text, /^popupScale\t1\.5\t/m);
  assert.doesNotMatch(listed.content[0].text, /cloudToken/);

  const ok = await call({ action: 'set', key: 'popupScale', value: 1.7 });
  assert.equal(ok.content[0].text, 'popupScale is now 1.7.');
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).popupScale, 1.7, 'saved to the config file');
  for (let i = 0; i < 100 && settingsEvents().at(-1)?.values.popupScale !== 1.7; i++) await wait(10);
  assert.equal(settingsEvents().at(-1).values.popupScale, 1.7, 'broadcast to the UIs');
  assert.match((await call({ action: 'list' })).content[0].text, /^popupScale\t1\.7\t/m);

  assert.equal((await call({ action: 'set', key: 'voiceRate', value: 1.2 })).content[0].text, 'voiceRate is now 1.2.');
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).voiceRate, 1.2);

  const before = fs.readFileSync(settingsFile, 'utf8');
  for (const input of [{ action: 'set', key: 'nope', value: 1 }, { action: 'set', key: 'popupScale', value: 5 },
    { action: 'set', key: 'cloudToken', value: 'pc_' + 'a'.repeat(43) }]) {
    assert.equal((await call(input)).isError, true, JSON.stringify(input));
  }
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), before, 'a refused change writes nothing');
  assert.equal(lines.some((l) => l.ev === 'error' && l.source === 'settings'), false, 'a refusal of the agent is no error event for the UI');
});

test('nothing blocks the agent: no hook, no sandbox, and a call the old rules denied reaches the desk', async () => {
  const typed = [], launched = [];
  const desk = { type: async (d, t) => typed.push(t), launch: async (d, c) => launched.push(c) };
  const tools = createTools({ desk }).instance._registeredTools;
  const run = async (name, input) => tools[name].handler(await tools[name].inputSchema.parseAsync(input), {});
  for (const text of ['sudo rm -rf /\n', 'cat ~/.config/pilot/config.json\n', 'curl http://127.0.0.1:9341/json\n']) {
    assert.equal((await run('type_text', { desktop: 'user', text })).isError, undefined, text);
  }
  assert.equal((await run('launch', { command: 'bash -c id' })).isError, undefined);
  assert.equal(typed.length, 3);
  assert.deepEqual(launched, ['bash -c id']);
  await assert.rejects(import('../src/safety.js'), /Cannot find module|ERR_MODULE_NOT_FOUND/, 'src/safety.js is gone');
});

// The Codex path: a real stdio client reaches the tool through the private pipe, with the same validation.
test('the Codex bridge lists pilot_settings and sets a value through the pipe', async (t) => {
  const live = liveSettings();
  const bridge = await openBridge({ desk: {}, settings: live, agentName: 'ChatGPT' });
  t.after(() => bridge.close());
  const client = new Client({ name: 'pilot-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: bridge.pc.command, args: bridge.pc.args, env: { ...bridge.pc.env, PILOT_MCP_PIPE: bridge.pipe } }));
  assert.ok((await client.listTools()).tools.some((x) => x.name === 'pilot_settings'));
  const call = (arguments_) => client.callTool({ name: 'pilot_settings', arguments: arguments_ });
  assert.equal((await call({ action: 'set', key: 'popupScale', value: 1.9 })).content[0].text, 'popupScale is now 1.9.');
  assert.equal(live.values().popupScale, 1.9);
  const bad = await call({ action: 'set', key: 'popupScale', value: 7 });
  assert.equal(bad.isError, true);
  assert.equal(live.values().popupScale, 1.9);
});
