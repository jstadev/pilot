import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgent, login, loginMethods, loginStatus, logout } from '../src/providers/index.js';

// The Claude SDK loads on first use; load it once, so the tests below run the path of a warm daemon.
await createAgent({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-auth-')) }).loadSdk();

const out = { signedIn: false, method: null, account: null };
const keyStatus = { signedIn: true, method: 'apiKey', account: null };

function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-auth-'));
  const env = {
    HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    PILOT_SUBSCRIPTION_LOGIN: '1',
  };
  for (const folder of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]) fs.mkdirSync(folder, { mode: 0o700 });
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('invalid login arguments and key-only builds reject subscription sign-in before launching a CLI', async (t) => {
  const stateDir = isolated(t);
  await assert.rejects(loginStatus('other'), /Unknown/);
  await assert.rejects(logout('other'), /Unknown/);
  assert.deepEqual(loginMethods(), ['subscription', 'apiKey']);
  for (const provider of ['claude', 'codex']) {
    await assert.rejects(login(provider, { method: 'other' }), /unavailable/);
    await assert.rejects(login(provider, { method: 'subscription', onUrl: 1 }), /callback/);
    for (const apiKey of [null, 1, '', ' \n', 'x\ny', 'x'.repeat(4097)]) {
      await assert.rejects(login(provider, { method: 'apiKey', apiKey }), /valid API key/);
    }
  }
  process.env.PILOT_SUBSCRIPTION_LOGIN = '0';
  assert.deepEqual(loginMethods(), ['apiKey']);
  for (const provider of ['claude', 'codex']) {
    await assert.rejects(login(provider, { method: 'subscription' }), /unavailable/);
  }
  assert.throws(() => createAgent({ stateDir }).warm(), /API key/);
  const agent = createAgent({ stateDir, provider: 'codex', createClient: () => assert.fail('Unexpected agent call') });
  const error = new Promise((resolve) => agent.once('error', resolve));
  agent.send('test');
  assert.match(await error, /API key/);
});

test('Claude key is stored for every profile and passed only to its SDK process', async (t) => {
  const stateDir = isolated(t);
  const key = 'example-for-local-test';
  assert.deepEqual(await loginStatus('claude'), out);
  const profile = process.env.CLAUDE_CONFIG_DIR;
  const before = process.env.ANTHROPIC_API_KEY;
  const seen = [];
  const query = ({ options }) => {
    seen.push(options.env.ANTHROPIC_API_KEY === key);
    return (async function* () { yield { type: 'result', subtype: 'success', result: 'OK' }; })();
  };
  const agent = createAgent({ stateDir, query });
  assert.deepEqual(await login('claude', { method: 'apiKey', apiKey: key }), keyStatus);
  assert.deepEqual(await loginStatus('claude'), keyStatus);
  assert.ok(process.env.ANTHROPIC_API_KEY === before);
  agent.warm();
  agent.close();
  assert.deepEqual(seen, [true]);
  // The key lives in the keys store (src/providers/keys.js), not in one Claude profile.
  process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'another');
  assert.deepEqual(await loginStatus('claude'), keyStatus);
  process.env.CLAUDE_CONFIG_DIR = profile;
  await logout('claude');
  assert.deepEqual(await loginStatus('claude'), out);
});

test('Codex CLI reads a test key from stdin, reports status without the key and logs out', async (t) => {
  isolated(t);
  assert.deepEqual(await loginStatus('codex'), out);
  process.env.PILOT_SUBSCRIPTION_LOGIN = '0';
  assert.deepEqual(await login('codex', { method: 'apiKey', apiKey: 'example-for-local-test' }), keyStatus);
  assert.deepEqual(await loginStatus('codex'), keyStatus);
  if (process.platform === 'linux') assert.equal(fs.statSync(path.join(process.env.CODEX_HOME, 'auth.json')).mode & 0o777, 0o600);
  await logout('codex');
  assert.deepEqual(await loginStatus('codex'), out);
});

// Headless only. Stop at the URL, before entering any account details.
test('bundled browser sign-ins deliver the provider URL, cancel and stay signed out', {
  skip: process.platform !== 'linux' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY,
}, async (t) => {
  isolated(t);
  for (const [provider, host] of [['claude', 'claude.ai'], ['codex', 'auth.openai.com']]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const delivered = [];
    try {
      await assert.rejects(login(provider, {
        method: 'subscription', signal: controller.signal,
        onUrl(url) { delivered.push(new URL(url).origin); controller.abort(); },
      }), /cancelled/);
      assert.deepEqual(delivered, ['https://' + host]);
      assert.deepEqual(await loginStatus(provider), out);
    } finally { clearTimeout(timer); }
  }
});

test('Claude closes a stale process on login changes and redacts keys from actions, text and memory', async (t) => {
  const stateDir = isolated(t);
  const apiKey = 'local-redaction-example';
  const query = ({ prompt }) => {
    async function* messages() {
      for await (const user of prompt) {
        assert.equal(user.type, 'user');
        yield { type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: apiKey, description: apiKey } },
          { type: 'text', text: apiKey },
        ] } };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: apiKey }] } };
        yield { type: 'result', subtype: 'success', result: apiKey };
      }
    }
    return messages();
  };
  const agent = createAgent({ stateDir, query });
  agent.warm();
  await login('claude', { method: 'apiKey', apiKey });
  assert.equal(agent.q, null);
  const emitted = [];
  for (const name of ['action', 'text', 'done']) agent.on(name, (event) => emitted.push(event));
  const result = new Promise((resolve) => agent.once('done', resolve));
  agent.send('read weather report');
  assert.equal((await result).summary, '[redacted]');
  assert.ok(!JSON.stringify(emitted).includes(apiKey));
  const dir = path.join(stateDir, 'turns');
  assert.ok(!fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').includes(apiKey));
  await logout('claude');
  assert.equal(agent.q, null);
});
