// test/e2e/run.mjs (npm run test:e2e): the pinned Electron zip in the download cache, and its refusals.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './helper.mjs';
import { findZip, zipName } from './run.mjs';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-run-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test('run.mjs: only an exact Electron version names a zip', () => {
  assert.equal(zipName('45.6.1', 'linux', 'x64'), 'electron-v45.6.1-linux-x64.zip');
  for (const bad of ['^45.6.1', '45.6', 'latest', '45.6.1/../x', undefined, '']) assert.throws(() => zipName(bad, 'linux', 'x64'), /not an exact version/);
});

test('run.mjs: the zip is found at the top of the cache or in a hash folder, never another version', () => {
  const cache = tmp();
  const name = 'electron-v45.6.1-linux-x64.zip';
  assert.equal(findZip(cache, name), null);
  assert.equal(findZip(path.join(cache, 'missing'), name), null);
  fs.mkdirSync(path.join(cache, 'abc'));
  fs.writeFileSync(path.join(cache, 'abc', 'electron-v45.5.0-linux-x64.zip'), '');
  assert.equal(findZip(cache, name), null);
  fs.writeFileSync(path.join(cache, 'abc', name), '');
  assert.equal(findZip(cache, name), path.join(cache, 'abc', name));
  fs.writeFileSync(path.join(cache, name), '');
  assert.equal(findZip(cache, name), path.join(cache, name));
});

test('run.mjs: with no Electron anywhere it stops with the reason and runs no test', () => {
  if (fs.existsSync(path.join(ROOT, 'node_modules', 'electron'))) return;
  const env = { ...process.env, ELECTRON_CACHE: tmp() };
  delete env.PILOT_E2E_ELECTRON;
  delete env.PILOT_E2E_APP;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test/e2e/run.mjs')], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^test:e2e: no Electron: node_modules\/electron is missing and .* has no electron-v[\d.]+-\w+-\w+\.zip\. Set PILOT_E2E_ELECTRON\.\n$/);
  assert.equal(r.stdout, '');
});
