import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createModels, download } from '../src/speech/models.js';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-speech-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('model IDs cannot select paths and each release is pinned', async (t) => {
  const dir = await temp(t);
  const models = await createModels(dir);
  const list = models.list();
  assert.deepEqual(list.filter((a) => a.kind === 'stt').map((a) => a.id), ['tiny', 'base', 'small', 'medium', 'turbo', 'parakeet']);
  for (const asset of list) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(asset.size > 0 && !asset.installed);
    assert.match(asset.url, /^https:\/\/github.com\/k2-fsa\/sherpa-onnx\/releases\/download\//);
  }
  await assert.rejects(models.ensure('../tiny'), /Unknown/);
  await assert.rejects(models.remove('..'), /Unknown/);
  await assert.rejects(createModels(''), /Invalid/);
  const file = join(dir, 'vad.part');
  await writeFile(file, Buffer.alloc(list.find((a) => a.id === 'vad').size));
  await assert.rejects(models.ensure('vad'), /SHA-256/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal(models.list().find((a) => a.id === 'vad').installed, false);
});

test('a short HTTP body resumes at the saved byte and verifies the whole result', async (t) => {
  const file = join(await temp(t), 'model.part');
  const data = Buffer.from('model contents');
  const ranges = [], progress = [];
  const server = createServer((req, res) => {
    ranges.push(req.headers.range);
    if (ranges.length === 1) return res.end(data.subarray(0, 5));
    if (ranges.length === 2) {
      res.writeHead(206, { 'Content-Range': 'bytes 5-13/14' });
      return res.end(data.subarray(5));
    }
    if (ranges.length === 3) return res.end(data); // Range ignored
    res.writeHead(206, { 'Content-Range': 'bytes 3-13/14' });
    res.end(data.subarray(3));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const asset = { url: 'http://127.0.0.1:' + server.address().port, size: data.length,
    sha256: createHash('sha256').update(data).digest('hex') };
  const run = () => download(asset, file, (n) => progress.push(n));
  await assert.rejects(run(), /resume/);
  assert.equal((await stat(file)).size, 5);
  await run();
  assert.deepEqual(await readFile(file), data);
  assert.equal(progress.at(-1), data.length);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(file, 'xx');
  await run();
  assert.deepEqual(await readFile(file), data);
  await writeFile(file, 'xx');
  await assert.rejects(run(), /206/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.deepEqual(ranges, [undefined, 'bytes=5-', 'bytes=2-', 'bytes=2-']);
});

test('accelerated weights have their own digest and cannot be selected by path', async (t) => {
  const dir = await temp(t);
  const gpu = await createModels(dir, undefined, ['vulkan']);
  const cpu = await createModels(dir);
  const shaders = gpu.list().filter((m) => m.name.startsWith('Whisper'));
  assert.equal(shaders.length, 5);
  for (const asset of shaders) {
    assert.match(asset.url, /^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\//);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(asset.sha256, cpu.list().find((m) => m.id === asset.id).sha256);
  }
  await assert.rejects(gpu.ensure('../ggml-tiny.bin'), /Unknown/);
  const partial = join(dir, 'ggml-tiny.bin.part');
  await writeFile(partial, 'interrupted');
  await gpu.remove('tiny');
  await assert.rejects(stat(partial), { code: 'ENOENT' });
});

test('startup verification shares a read and leaves damaged weights untouched', async (t) => {
  const dir = await temp(t);
  const models = await createModels(dir);
  const path = join(dir, 'vad', 'silero_vad.onnx');
  await mkdir(join(dir, 'vad'));
  await writeFile(path, 'corrupt');
  const check = models.verify('vad');
  assert.equal(models.verify('vad'), check);
  assert.equal(await check, false);
  assert.equal(await readFile(path, 'utf8'), 'corrupt');
  assert.throws(() => models.verify('..'), /Unknown/);
});
