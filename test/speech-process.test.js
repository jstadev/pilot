// QA bug 6 (docs/QA.md): a speech helper process must end with the app, also while it is busy in native code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeAll, helper } from '../src/speech/process.js';
import { createSpeech } from '../src/speech/index.js';

const busy = new URL('./fixtures/busy-helper.mjs', import.meta.url);
const parent = fileURLToPath(new URL('./fixtures/helper-parent.mjs', import.meta.url));
const whisper = fileURLToPath(new URL('../src/speech/whisper.js', import.meta.url));

// A PID that this test started runs (a zombie counts as gone).
function alive(pid) {
  try { return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
}
async function gone(pid, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
}
const linux = { skip: process.platform !== 'linux' && 'reads /proc' };

test('close ends a helper that blocks its thread', linux, async () => {
  const h = helper(busy);
  assert.equal(await h.call({}), 'busy');
  assert.ok(alive(h.pid));
  h.close();
  assert.ok(await gone(h.pid), 'the busy helper still runs after close');
  await assert.rejects(h.call({}), /unavailable/);
  h.close(); // a second close is safe
});

test('a call right after close is refused at once, not sent to the dying helper', linux, async () => {
  const h = helper(busy);
  assert.equal(await h.call({}), 'busy');
  h.close();
  await assert.rejects(h.call({}), /unavailable/);
  assert.ok(await gone(h.pid));
});

test('createSpeech().close ends every running helper', linux, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-close-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const speech = await createSpeech({ dir });
  const a = helper(busy), b = helper(busy);
  t.after(() => { a.close(); b.close(); });
  await Promise.all([a.call({}), b.call({})]);
  speech.close();
  assert.ok(await gone(a.pid) && await gone(b.pid), 'a helper still runs after speech.close()');
  speech.close();
  closeAll();
});

// Runs the parent fixture; returns its process and the helper PID that it prints.
async function start(file, mode) {
  const p = spawn(process.execPath, [parent, file, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(p.stdout, 'data');
  return { p, pid: Number(String(line).trim()) };
}

test('a parent that exits ends its busy helper', linux, async () => {
  const { p, pid } = await start(fileURLToPath(busy), 'exit');
  try {
    assert.ok(Number.isInteger(pid) && pid > 0);
    const [code] = await once(p, 'exit');
    assert.equal(code, 0);
    assert.ok(await gone(pid), 'the helper still runs after its parent exited');
  } finally { if (alive(pid)) process.kill(pid, 'SIGKILL'); }
});

test('a killed parent ends its idle whisper helper (disconnect)', linux, async () => {
  const { p, pid } = await start(whisper, 'stay');
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(alive(pid));
    p.kill('SIGKILL');
    await once(p, 'exit');
    assert.ok(await gone(pid), 'the whisper helper still runs after its parent was killed');
  } finally { if (alive(pid)) process.kill(pid, 'SIGKILL'); }
});
