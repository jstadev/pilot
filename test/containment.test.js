// Agent freedom: the agent env holds only allowed names, the shell has no sandbox and no hook, and pilot_settings changes
// Pilot through the real daemon.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { agentEnv } from '../src/providers/auth.js';
import { Agent, SHELL_TOOLS, shellOptions } from '../src/providers/claude.js';
import { createDaemon } from '../src/main.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-contain-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('finding 12: the agent env holds only allowed names', () => {
  const base = {
    PATH: '/usr/bin', HOME: '/home/u', USER: 'u', LANG: 'en_US.UTF-8', LC_ALL: 'C', TZ: 'UTC', XDG_RUNTIME_DIR: '/run/user/1', TMPDIR: '/tmp',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', APPDATA: 'a', LOCALAPPDATA: 'b',
    USERPROFILE: 'c', ProgramData: 'd', PROCESSOR_ARCHITECTURE: 'AMD64', NUMBER_OF_PROCESSORS: '8', COMSPEC: 'cmd', PATHEXT: '.EXE',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CODEX_HOME: '/home/u/.codex', HTTPS_PROXY: 'http://proxy:3128',
    AWS_SECRET_ACCESS_KEY: 's', STRIPE_SECRET_KEY: 's', GH_PAT: 's', DATABASE_URL: 'postgres://u:p@h/d', NPM_AUTH: 's', SSH_AUTH_SOCK: '/tmp/ssh',
    ANTHROPIC_API_KEY: 's', OPENAI_API_KEY: 's', GITHUB_TOKEN: 's', MY_PASSWORD: 's', PILOT_RUNTIME: '/run/user/1/pilot', NODE_OPTIONS: '--require x',
    LD_PRELOAD: '/tmp/x.so', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1', SWAYSOCK: '/x', HYPRLAND_INSTANCE_SIGNATURE: 'h',
  };
  const env = agentEnv(base);
  assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CODEX_HOME', 'COMSPEC',
    'DBUS_SESSION_BUS_ADDRESS', 'HOME', 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'PATH', 'PATHEXT',
    'PROCESSOR_ARCHITECTURE', 'Path', 'ProgramData', 'SystemRoot', 'TMPDIR', 'TZ', 'USER', 'USERPROFILE', 'XDG_RUNTIME_DIR', 'windir'].sort());
  const own = agentEnv(base, { WAYLAND_DISPLAY: 'wayland-7', SWAYSOCK: '/run/s.sock' });
  assert.equal(own.WAYLAND_DISPLAY, 'wayland-7');
  assert.equal(own.SWAYSOCK, '/run/s.sock');
  assert.equal(agentEnv({ PATH: 5, HOME: '/h' }).PATH, undefined, 'a value that is not text is dropped');
});

test('shell off: no shell tools; on: no sandbox and no limit', () => {
  assert.deepEqual(shellOptions(false), { disallowedTools: SHELL_TOOLS });
  assert.deepEqual(shellOptions(undefined), { disallowedTools: SHELL_TOOLS });
  assert.deepEqual(shellOptions('true'), { disallowedTools: SHELL_TOOLS }, 'only true turns it on');
  assert.deepEqual(SHELL_TOOLS, ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch']);
  assert.deepEqual(shellOptions(true), {});
});

// The real caller: the daemon passes the setting to the Claude provider, which passes it to query().
test('round trip: pilot set shellAccess reaches the options of query()', async (t) => {
  const seen = [];
  const query = ({ options }) => {
    seen.push(options);
    const it = (async function* () { /* no messages */ })();
    it.interrupt = async () => {};
    it.close = () => {};
    return it;
  };
  await new Agent({ stateDir: tmp() }).loadSdk();
  const runtime = path.join(tmp(), 'run'), stateDir = tmp();
  const d = await createDaemon({ runtime, stateDir, settingsFile: path.join(tmp(), 'config.json'), bindsFile: null, speech: null, platform: null,
    provider: { createAgent: (o) => new Agent({ ...o, query, binaries: { find: () => '/bin/true' } }) },
    Desk: class { constructor() { this.own = null; } on() {} off() {} close() {} }, Voice: class { constructor() {} on() {} stop() {} close() {} } });
  t.after(() => d.close());
  const sock = net.connect(path.join(runtime, 'ctl.sock'));
  await new Promise((r) => sock.on('connect', r));
  t.after(() => sock.destroy());
  const lines = [];
  sock.setEncoding('utf8').on('data', (c) => lines.push(...c.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  sock.write('{"cmd":"warm"}\n');
  for (let i = 0; i < 100 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen[0].sandbox, undefined, 'default: the shell is on, with no sandbox');
  assert.equal(seen[0].hooks, undefined, 'no deny hook');
  assert.equal(seen[0].disallowedTools, undefined);
  assert.equal(seen[0].permissionMode, 'bypassPermissions', 'no permission prompt');
  sock.write('{"cmd":"set","key":"shellAccess","value":false}\n{"cmd":"warm"}\n');
  for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.length, 2, JSON.stringify(lines.filter((l) => l.ev === 'error')));
  assert.deepEqual(seen[1].disallowedTools, SHELL_TOOLS, 'off: no shell');
  assert.equal(seen[1].sandbox, undefined);
  sock.write('{"cmd":"set","key":"shellAccess","value":"yes"}\n');
  for (let i = 0; i < 100 && !lines.some((l) => l.ev === 'error'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(lines.find((l) => l.ev === 'error').message, /shellAccess must be a boolean/);
});
