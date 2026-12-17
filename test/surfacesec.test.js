// Round 6 surface audit: the fixes of the control socket and the Pilot Cloud client, each against a real socket or a real server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ipc, validate, ctlPath } from '../src/ipc.js';
import { CloudError, createCloud } from '../src/cloud-client.js';
import { startFakeCloud } from './fixtures/fake-cloud.mjs';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-surf-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// On a new connection: the ui key, then one command. Resolves whether the Ipc trusts that connection, and any error text.
async function trustedAfterKey(ipc, key) {
  const seen = new Promise((resolve) => ipc.once('command', (cmd, sock) => resolve(ipc.trusted(sock))));
  const sock = net.connect(ipc.path);
  const errors = [];
  sock.setEncoding('utf8');
  sock.on('data', (d) => errors.push(d));
  await new Promise((r) => sock.once('connect', r));
  sock.write(JSON.stringify({ cmd: 'ui', key }) + '\n{"cmd":"status"}\n');
  const trusted = await seen;
  sock.destroy();
  return { trusted, errors: errors.join('') };
}

test('S1 a second daemon on a busy socket leaves the ui.key of the running daemon as it was', async () => {
  const runtime = path.join(tmp(), 'run');
  const ipc = new Ipc({ runtime });
  await ipc.start();
  try {
    const before = fs.readFileSync(ipc.keyFile, 'utf8');
    await assert.rejects(new Ipc({ runtime }).start(), /Another Pilot daemon/);
    const now = fs.readFileSync(ipc.keyFile, 'utf8');
    assert.equal(now, before);
    // The bar reads ui.key on each connect: the key in the file must still open the confirm door.
    const { trusted, errors } = await trustedAfterKey(ipc, now);
    assert.equal(errors, '');
    assert.equal(trusted, true);
  } finally { ipc.close(); }
});

test('S1 the same on a Windows named pipe path', async (t) => {
  const cwd = process.cwd(), dir = tmp(), runtime = path.join(dir, 'run');
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const file = ctlPath(runtime, { platform: 'win32', user: 'surf' });
  const ipc = new Ipc({ runtime, path: file });
  await ipc.start();
  try {
    const before = fs.readFileSync(ipc.keyFile, 'utf8');
    await assert.rejects(new Ipc({ runtime, path: file }).start(), /Another Pilot daemon/);
    assert.equal(fs.readFileSync(ipc.keyFile, 'utf8'), before);
    assert.equal((await trustedAfterKey(ipc, before)).trusted, true);
  } finally { ipc.close(); }
});

test('S2 validate refuses a cmd that is not text (an array is not coerced to its name)', () => {
  for (const cmd of [['status'], ['confirm'], ['ui'], { toString: 'x' }, 5, true]) {
    assert.equal(validate({ cmd }).error, 'The cmd field is missing.', JSON.stringify(cmd));
  }
  assert.deepEqual(validate({ cmd: 'status' }), { cmd: { cmd: 'status' } });
});

// ---- Pilot Cloud client ----
// A device over its limit hears the server sentence with status 429 (the voice retries it later); the token goes in the
// Authorization header of the configured origin only.
test('S3 the client passes a 429 of Pilot Cloud on with its status and sentence', async () => {
  const token = 'pc_' + 'Z9y8X7w6V5'.repeat(4) + 'abc', c = await startFakeCloud({ token, perMinute: 2 });
  try {
    const cloud = createCloud({ url: c.url, token }), pcm = new Int16Array(16000);
    assert.equal((await cloud.stt(pcm, 'en')).text, 'Open the mail');
    assert.equal((await cloud.stt(pcm, 'en')).text, 'Open the mail');
    await assert.rejects(cloud.stt(pcm, 'en'), (e) => e instanceof CloudError && e.status === 429 && e.message === 'Too many requests this minute. Wait a moment.');
    assert.ok(c.seen.every((r) => r.auth === 'Bearer ' + token));
    assert.ok(!JSON.stringify(c.seen.map((r) => r.path + (r.lang ?? ''))).includes(token), 'the token never goes in a URL');
  } finally { await c.close(); }
});

// The real caller: createDaemon (src/main.js) starts the Ipc. Stand-ins for the agent, desk and voice parts.
test('S1 round trip: a second createDaemon on the same runtime fails, and the bar can still answer a confirm', async () => {
  const { createDaemon } = await import('../src/main.js');
  const { EventEmitter } = await import('node:events');
  class Agent extends EventEmitter { warm() {} send() {} interrupt() {} reset() {} close() {} get state() { return { agent: 'idle', session: null, model: 'opus' }; } }
  class Desk extends EventEmitter { hypr() { return Promise.resolve(''); } start() { return Promise.resolve(); } close() {} get ownUp() { return true; } setPeek() {} }
  class Voice extends EventEmitter { constructor() { super(); this.listening = false; this.state = 'off'; } start() {} retag() {} setLang() {} stop() {} }
  const runtime = path.join(tmp(), 'run');
  const make = () => createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(tmp(), 'config.json'), bindsFile: null, config: { model: 'opus' },
    provider: { createAgent: () => new Agent() }, speech: null, platform: null, Desk, Voice });
  const d = await make();
  try {
    await assert.rejects(make(), /Another Pilot daemon/);
    const sock = net.connect(path.join(runtime, 'ctl.sock'));
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => { buf += c; });
    await new Promise((r) => sock.once('connect', r));
    sock.write(JSON.stringify({ cmd: 'ui', key: fs.readFileSync(path.join(runtime, 'ui.key'), 'utf8') }) + '\n');
    sock.write(JSON.stringify({ cmd: 'confirm', id: 'a'.repeat(32), allow: false }) + '\n');
    for (const end = Date.now() + 2000; !buf.includes('\n') && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    sock.destroy();
    // A trusted client hears that no question is open; an untrusted one would hear "Only the Pilot app or bar can answer".
    assert.match(buf, /No open question has this id/);
  } finally { await d.close(); }
});
