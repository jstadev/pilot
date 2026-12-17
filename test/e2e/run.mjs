// npm run test:e2e: the Electron end-to-end suite as one command.
// Electron: PILOT_E2E_APP or PILOT_E2E_ELECTRON when set, else node_modules/electron, else the zip of the pinned
// version (package.json devDependencies) from the Electron download cache, unpacked once into that cache.
// Display: on Linux with no DISPLAY and no WAYLAND_DISPLAY, the suite runs under xvfb-run.
// Extra arguments go to node --test (e.g. --test-name-pattern=quit).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const fail = (msg) => { console.error(`test:e2e: ${msg}`); process.exit(1); };

// The cache folder of @electron/get and electron-builder.
function cacheDir() {
  if (process.env.ELECTRON_CACHE) return process.env.ELECTRON_CACHE;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'electron');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron', 'Cache');
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'electron');
}

const BINARY = { linux: 'electron', win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron' };

// The pinned version only: a different Electron would test another runtime than the one the app ships.
export function zipName(version, platform = process.platform, arch = process.arch) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`devDependencies.electron is not an exact version: ${version}`);
  return `electron-v${version}-${platform}-${arch}.zip`;
}

// The zip in the cache: at its top level (@electron/get before v2) or in a hash folder (electron-builder, @electron/get).
export function findZip(dir, name) {
  const direct = path.join(dir, name);
  if (fs.existsSync(direct)) return direct;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const file = path.join(dir, e.name, name);
    if (e.isDirectory() && fs.existsSync(file)) return file;
  }
  return null;
}

// Unpacks the zip next to it once; a half-done unpack never counts, because the folder gets its name only at the end.
function unpack(zip, name) {
  const dest = path.join(path.dirname(zip), 'pilot-e2e', name.replace(/\.zip$/, ''));
  const bin = path.join(dest, BINARY[process.platform]);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(dest + '.part-');
  try {
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1]', zip, tmp], { stdio: 'inherit' });
    } else {
      execFileSync('unzip', ['-q', zip, '-d', tmp], { stdio: 'inherit' });
    }
    fs.renameSync(tmp, dest);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return bin;
}

function electron() {
  if (process.env.PILOT_E2E_APP || process.env.PILOT_E2E_ELECTRON) return null;
  try { return createRequire(path.join(root, 'package.json'))('electron'); } catch { /* not installed: the cache */ }
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies?.electron;
  const name = zipName(version);
  const zip = findZip(cacheDir(), name);
  if (!zip) fail(`no Electron: node_modules/electron is missing and ${cacheDir()} has no ${name}. Set PILOT_E2E_ELECTRON.`);
  return unpack(zip, name);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = { ...process.env };
  const bin = electron();
  if (bin) env.PILOT_E2E_ELECTRON = bin;
  const files = fs.readdirSync(here).filter((f) => f.endsWith('.e2e.test.js')).map((f) => path.join(here, f));
  let cmd = [process.execPath, '--test', '--test-concurrency=1', ...process.argv.slice(2), ...files];
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) cmd = ['xvfb-run', '-a', ...cmd];
  const run = spawnSync(cmd[0], cmd.slice(1), { cwd: root, env, stdio: 'inherit' });
  if (run.error) fail(`${cmd[0]} did not start: ${run.error.message}`);
  process.exit(run.status ?? 1);
}
