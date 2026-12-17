import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { repack } from '../deploy/repack-appimage.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A decoy magic string in the prefix must not determine the filesystem offset.
  return { dir, file: path.join(dir, 'Pilot test.AppImage'), runtime: Buffer.from('prefix hsqs more bytes') };
}

test('repack rejects changed launchers, bad offsets and unknown block sizes without replacing the input', async (t) => {
  const { dir, file, runtime } = fixture(t);
  for (const bytes of [Buffer.from('other launcher'), Buffer.concat([runtime, Buffer.from('xhsqs')])]) {
    fs.writeFileSync(file, bytes);
    await assert.rejects(repack(file, runtime), /runtime or SquashFS offset/);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  await assert.rejects(repack(file, runtime, '4M'), /block size/);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
});

test('repack round trip preserves files, links and runtime and replaces the embedded block map', async (t) => {
  if (['mksquashfs', 'unsquashfs'].some((bin) => spawnSync(bin, ['-version']).error?.code === 'ENOENT')) {
    return t.skip('Needs the Linux packaging tools.');
  }
  try { import.meta.resolve('app-builder-lib'); } catch { return t.skip('Needs the electron-builder dev dependency.'); }
  const { dir, file, runtime } = fixture(t);
  const root = path.join(dir, 'app'), offset = ['-offset', String(runtime.length)];
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'AppRun'), 'Pilot', { mode: 0o755 });
  fs.symlinkSync('AppRun', path.join(root, 'link'));
  execFileSync('mksquashfs', [root, file, ...offset, '-noappend', '-no-progress', '-processors', '1']);
  fs.writeFileSync(file, runtime, { flag: 'r+' });
  fs.appendFileSync(file, 'stale block map');
  fs.chmodSync(file, 0o755);
  await repack(file, runtime);
  assert.equal(fs.readFileSync(file).readUInt32LE(runtime.length + 12), 128 * 1024);
  await repack(file, runtime, '1M');
  const bytes = fs.readFileSync(file);
  assert.deepEqual(bytes.subarray(0, runtime.length), runtime);
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.equal(bytes.readUInt32LE(runtime.length + 12), 1048576);
  assert.equal(bytes.readUInt16LE(runtime.length + 20), 6); // SquashFS zstd
  const end = bytes.length - 4, start = end - bytes.readUInt32BE(end);
  const map = JSON.parse(inflateRawSync(bytes.subarray(start, end)));
  assert.equal(map.files[0].sizes.reduce((n, size) => n + size, 0), start);
  const out = path.join(dir, 'unpacked');
  execFileSync('unsquashfs', [...offset, '-no-progress', '-dest', out, file]);
  assert.equal(fs.readlinkSync(path.join(out, 'link')), 'AppRun');
  assert.equal(fs.readFileSync(path.join(out, 'link'), 'utf8'), 'Pilot');
  assert.ok(fs.statSync(path.join(out, 'AppRun')).mode & 0o111);
});
