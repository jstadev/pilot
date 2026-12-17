// Agent binaries on first use (src/agent-binary.js): a local fake npm registry, real tarballs, real files.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { agentBinaries, downloads, pin, target } from '../src/agent-binary.js';
import { Agent } from '../src/providers/claude.js';
import { createDaemon } from '../src/main.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-agentbin-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const PKG = '@anthropic-ai/claude-agent-sdk-linux-x64', WHERE = { platform: 'linux', arch: 'x64', libc: 'glibc' };

// An npm tarball ("package/" folder) with a claude binary that prints its arguments.
function tarball() {
  const src = tmp();
  fs.mkdirSync(path.join(src, 'package'));
  fs.writeFileSync(path.join(src, 'package', 'claude'), '#!/bin/sh\necho "fake claude $*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(src, 'package', 'package.json'), JSON.stringify({ name: PKG, version: '9.9.9' }));
  const file = path.join(src, 'pkg.tgz');
  execFileSync('tar', ['-czf', file, '-C', src, 'package']);
  const bytes = fs.readFileSync(file);
  return { bytes, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
}

function lock(integrity) {
  const file = path.join(tmp(), 'package-lock.json');
  fs.writeFileSync(file, JSON.stringify({ packages: { [`node_modules/${PKG}`]: { version: '9.9.9',
    resolved: `https://registry.npmjs.org/${PKG}/-/claude-agent-sdk-linux-x64-9.9.9.tgz`, integrity } } }));
  return file;
}

// The fake registry serves the tarball at the path of the lock's `resolved` URL.
async function registry(bytes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url !== `/${PKG}/-/claude-agent-sdk-linux-x64-9.9.9.tgz`) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': bytes.length });
    // Two halves, so the download sends progress before the end.
    res.write(bytes.subarray(0, bytes.length >> 1));
    setTimeout(() => res.end(bytes.subarray(bytes.length >> 1)), 120);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}

const freePort = async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
};

test('target picks the package for the OS, CPU and libc', () => {
  assert.deepEqual(target('claude', WHERE), { pkg: PKG, bin: 'claude' });
  assert.equal(target('claude', { ...WHERE, libc: 'musl' }).pkg, PKG + '-musl');
  assert.deepEqual(target('claude', { platform: 'win32', arch: 'x64' }), { pkg: '@anthropic-ai/claude-agent-sdk-win32-x64', bin: 'claude.exe' });
  assert.deepEqual(target('codex', { ...WHERE, libc: 'musl' }), { pkg: '@openai/codex-linux-x64', bin: 'vendor/x86_64-unknown-linux-musl/bin/codex' });
  assert.equal(target('codex', { platform: 'darwin', arch: 'arm64' }).bin, 'vendor/aarch64-apple-darwin/bin/codex');
  assert.throws(() => target('codex', { platform: 'linux', arch: 'ia32' }), /no agent for linux ia32/);
  assert.throws(() => target('gemini', WHERE), /Unknown agent provider/);
  // The real lock pins both packages of this computer with a sha512.
  for (const p of ['claude', 'codex']) assert.match(pin(target(p, WHERE).pkg).integrity, /^sha512-/);
});

test('download, integrity check, extract to <stateDir>/agents/<package>@<version> 0700, run; one download at a time', async () => {
  const { bytes, integrity } = tarball();
  const reg = await registry(bytes), stateDir = tmp();
  const events = [], onProgress = (p) => events.push(p);
  downloads.on('progress', onProgress);
  try {
    const bins = agentBinaries({ stateDir, registry: reg.url, lockFile: lock(integrity), dev: false, ...WHERE });
    assert.equal(bins.find('claude'), null);
    const [file, same] = await Promise.all([bins.ensure('claude'), bins.ensure('claude')]);
    assert.equal(file, same);
    assert.equal(reg.hits.length, 1);
    const dir = path.join(stateDir, 'agents', `${PKG}@9.9.9`);
    assert.equal(file, path.join(dir, 'claude'));
    assert.equal((fs.statSync(dir).mode & 0o777).toString(8), '700');
    assert.equal(execFileSync(file, ['auth', 'status'], { encoding: 'utf8' }), 'fake claude auth status\n');
    assert.equal(fs.existsSync(dir + '.part'), false);
    assert.deepEqual(fs.readdirSync(path.join(stateDir, 'agents', '@anthropic-ai')), [`claude-agent-sdk-linux-x64@9.9.9`]);
    assert.equal(bins.find('claude'), file);
    assert.deepEqual(events.map((e) => e.status).filter((s, i, a) => s !== a[i - 1]), ['downloading', 'installing', 'ready']);
    assert.ok(events.some((e) => e.status === 'downloading' && e.received > 0 && e.received < bytes.length), 'progress before the end');
    assert.deepEqual(events.at(-1), { provider: 'claude', received: bytes.length, total: bytes.length, status: 'ready' });
    // Installed: the next ensure downloads nothing.
    assert.equal(await bins.ensure('claude'), file);
    assert.equal(reg.hits.length, 1);
  } finally { downloads.off('progress', onProgress); await reg.close(); }
});

test('a bad integrity deletes the file and gives one clear sentence', async () => {
  const { bytes } = tarball();
  const reg = await registry(bytes), stateDir = tmp();
  try {
    const wrong = 'sha512-' + createHash('sha512').update('other').digest('base64');
    const bins = agentBinaries({ stateDir, registry: reg.url, lockFile: lock(wrong), dev: false, ...WHERE });
    await assert.rejects(bins.ensure('claude'), { message: 'The Claude agent download failed its integrity check. Try again.' });
    assert.deepEqual(fs.readdirSync(path.join(stateDir, 'agents', '@anthropic-ai')), []);
    assert.equal(bins.find('claude'), null);
  } finally { await reg.close(); }
});

test('offline gives a clear error and a retry works; a lock without the package says so', async () => {
  const { bytes, integrity } = tarball();
  const stateDir = tmp(), lockFile = lock(integrity);
  const offline = agentBinaries({ stateDir, registry: `http://127.0.0.1:${await freePort()}`, lockFile, dev: false, ...WHERE });
  await assert.rejects(offline.ensure('claude'), { message: 'The Claude agent did not download. Check your connection and try again.' });
  assert.deepEqual(fs.readdirSync(path.join(stateDir, 'agents', '@anthropic-ai')), []);
  const reg = await registry(bytes);
  try {
    // A registry answer other than 200 (here 404) is the same plain sentence.
    const other = lock(integrity);
    fs.writeFileSync(other, fs.readFileSync(other, 'utf8').replace('9.9.9.tgz', '0.0.0.tgz'));
    await assert.rejects(agentBinaries({ stateDir, registry: reg.url, lockFile: other, dev: false, ...WHERE }).ensure('claude'),
      { message: 'The Claude agent did not download. Check your connection and try again.' });
    // Try again, now online.
    const retry = agentBinaries({ stateDir, registry: reg.url, lockFile, dev: false, ...WHERE });
    assert.equal(await retry.ensure('claude'), path.join(stateDir, 'agents', `${PKG}@9.9.9`, 'claude'));
  } finally { await reg.close(); }
  assert.throws(() => agentBinaries({ stateDir, lockFile, dev: false, ...WHERE }).find('codex'), /has no pinned version in package-lock.json/);
});

test('a dev tree uses node_modules and downloads nothing', async () => {
  const stateDir = tmp(), port = await freePort();
  const bins = agentBinaries({ stateDir, registry: `http://127.0.0.1:${port}` });
  for (const p of ['claude', 'codex']) {
    const file = await bins.ensure(p);
    assert.ok(file.includes(`${path.sep}node_modules${path.sep}`), file);
    assert.ok(fs.statSync(file).size > 1e6);
  }
  assert.equal(fs.existsSync(path.join(stateDir, 'agents')), false);
});

// A Claude agent whose binary is missing: the message waits for the download, then the SDK gets the binary path.
function fakeQuery() {
  const calls = [];
  const fn = ({ prompt, options }) => {
    const call = { options, closed: false };
    calls.push(call);
    async function* gen() {
      for await (const m of prompt) {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' };
        yield { type: 'result', subtype: 'success', is_error: false, result: `Did: ${m.message.content}`, duration_ms: 5 };
      }
    }
    const it = gen();
    it.interrupt = async () => {};
    it.close = () => { call.closed = true; };
    return it;
  };
  fn.calls = calls;
  return fn;
}
const fakeBinaries = (fail) => {
  let file = null;
  const b = { ensures: 0, find: () => file, ensure: async () => {
    b.ensures++;
    await new Promise((r) => setTimeout(r, 30));
    if (fail) throw new Error('The Claude agent did not download. Check your connection and try again.');
    return (file = '/opt/fake/claude');
  } };
  return b;
};
const next = (em, ev) => new Promise((r) => em.once(ev, r));

test('Claude: a message waits for the binary download, then runs with pathToClaudeCodeExecutable', async () => {
  const query = fakeQuery(), binaries = fakeBinaries();
  const agent = new Agent({ desk: {}, stateDir: tmp(), query, binaries });
  const phases = [];
  agent.on('state', (s) => phases.push(s.agent));
  const done = next(agent, 'done');
  agent.send('open the weather');
  agent.send('in Athens');
  assert.equal(agent.state.agent, 'thinking');
  assert.equal(query.calls.length, 0);
  assert.equal((await done).summary, 'Did: open the weather');
  assert.equal(binaries.ensures, 1);
  assert.equal(query.calls.length, 1);
  assert.equal(query.calls[0].options.pathToClaudeCodeExecutable, '/opt/fake/claude');
  // Both held messages run, in order, on the same process.
  const second = next(agent, 'done');
  assert.equal((await second).summary, 'Did: in Athens');
  assert.equal(query.calls.length, 1);
  assert.equal(phases[0], 'thinking');
  agent.close();
});

test('Claude: a held message times its turn from the send, so firstMs includes the wait', async () => {
  const binaries = fakeBinaries();
  const query = ({ prompt }) => {
    const it = (async function* () {
      for await (const m of prompt) {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1234-abcd' };
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date', description: 'Show the date' } }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', duration_ms: 5 };
      }
    })();
    it.close = () => {};
    return it;
  };
  const agent = new Agent({ desk: {}, stateDir: tmp(), query, binaries });
  const done = next(agent, 'done');
  agent.send('what time is it');
  const d = await done;
  assert.ok(d.firstMs >= 25 && d.firstMs < 2000, `firstMs ${d.firstMs}`);
  agent.close();
});

test('Claude: a failed download gives one error, ends the wait, and a retry downloads again', async () => {
  const binaries = fakeBinaries(true), query = fakeQuery();
  const agent = new Agent({ desk: {}, stateDir: tmp(), query, binaries });
  const errors = [];
  agent.on('error', (m) => errors.push(m));
  agent.send('hello');
  agent.warm();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(errors, ['The Claude agent did not download. Check your connection and try again.']);
  assert.equal(agent.state.agent, 'idle');
  assert.equal(query.calls.length, 0);
  agent.send('hello again');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(binaries.ensures, 2);
  assert.equal(errors.length, 2);
});

test('Claude: warm with no binary downloads it, then starts the process', async () => {
  const query = fakeQuery(), binaries = fakeBinaries();
  const agent = new Agent({ desk: {}, stateDir: tmp(), query, binaries });
  agent.warm();
  assert.equal(query.calls.length, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(query.calls.length, 1);
  agent.close();
});

class Desk extends EventEmitter { start() {} close() {} get ownUp() { return false; } setPeek() {} }
class Voice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'off'; }
  start() { this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  stop() { if (!this.listening) return; this.listening = false; this.state = 'off'; this.emit('state', 'off'); }
  retag() {}
  setLang() {}
}

test('daemon: no provider process at start or at a provider change; idle close after the timeout; the next turn resumes', async (t) => {
  process.env.PILOT_IDLE_CLOSE_MS = '150';
  t.after(() => { delete process.env.PILOT_IDLE_CLOSE_MS; });
  const query = fakeQuery(), stateDir = tmp(), made = [];
  const provider = {
    createAgent: (o) => { const a = new Agent({ ...o, query, binaries: { find: () => '/opt/fake/claude', ensure: async () => '/opt/fake/claude' } }); made.push(a); return a; },
    loginStatus: async () => ({}), login: async () => {},
  };
  const daemon = await createDaemon({ runtime: tmp(), stateDir, settingsFile: path.join(tmp(), 'c.json'), bindsFile: null,
    provider, speech: null, platform: null, Desk, Voice });
  t.after(() => daemon.close());
  const ev = (cmd) => daemon.ipc.emit('command', cmd, { write() {}, destroyed: false, writable: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(query.calls.length, 0, 'no process at daemon start');
  // Listening in agent mode starts the warm process.
  ev({ cmd: 'listen', on: true, mode: 'agent' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(query.calls.length, 1);
  // While it listens, nothing closes.
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(query.calls[0].closed, false);
  ev({ cmd: 'listen', on: false });
  const done = next(daemon.agent, 'done');
  ev({ cmd: 'send', text: 'first task' });
  assert.equal((await done).summary, 'Did: first task');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(query.calls[0].closed, true, 'closed after the idle time');
  assert.equal(daemon.agent.state.session, 'sess-1234-abcd');
  const again = next(daemon.agent, 'done');
  ev({ cmd: 'send', text: 'second task' });
  assert.equal((await again).summary, 'Did: second task');
  assert.equal(query.calls.length, 2);
  assert.equal(query.calls[1].options.resume, 'sess-1234-abcd');
  // A provider change starts no process.
  ev({ cmd: 'set', key: 'provider', value: 'codex' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(made.length, 2);
  assert.equal(query.calls.length, 2);
});
