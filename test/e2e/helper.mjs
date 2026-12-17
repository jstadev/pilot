// End-to-end helper: starts the real Electron app (app/main.js) with Playwright's Electron support, in its own home,
// data folder, runtime dir and CDP ports, so it never meets a running Pilot. Needs an Electron binary and a display.
// Electron: PILOT_E2E_ELECTRON, else node_modules/electron. Display: the desktop, or Xvfb (xvfb-run) without one.
// PILOT_E2E_APP: the program of a packaged build (e.g. dist/linux-unpacked/pilot), which then runs instead of the dev tree.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Speech models for the tests that need them (vad, base, two voices, clips/): PILOT_MODELS, else ./models.
const MODELS = path.resolve(process.env.PILOT_MODELS || path.join(ROOT, 'models'));

function electronBinary() {
  if (process.env.PILOT_E2E_ELECTRON) return process.env.PILOT_E2E_ELECTRON;
  try { return createRequire(import.meta.url)('electron'); } catch { return null; }
}
const APP = process.env.PILOT_E2E_APP || null;
export const ELECTRON = APP || electronBinary();
// The reason the e2e tests skip, or false when they run.
export const skip = !ELECTRON || !fs.existsSync(ELECTRON) ? 'no Electron binary (set PILOT_E2E_ELECTRON)'
  : !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'no display (run under xvfb-run)' : false;
export const clipsDir = path.join(MODELS, 'clips');
// The reason a test that needs the speech models skips, or false when they exist.
export const modelsSkip = skip || (fs.existsSync(path.join(MODELS, 'vad')) ? false : `no speech models in ${MODELS} (set PILOT_MODELS)`);

const homes = [];
// A fresh home. firstRunDone: skip the first-run window. models: copy the small speech set (vad, base, two voices).
export function home({ firstRunDone = false, models = false, config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-e2e-'));
  homes.push(dir);
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  if (firstRunDone) fs.writeFileSync(path.join(data, 'app.json'), JSON.stringify({ firstRunDone: true }), { mode: 0o600 });
  if (config) fs.writeFileSync(path.join(data, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config), { mode: 0o600 });
  if (models) {
    if (modelsSkip) throw new Error(`cannot copy the speech models: ${modelsSkip}`);
    for (const id of ['vad', 'base', 'el_GR-rapunzelina-low', 'en_US-ljspeech-medium']) {
      fs.cpSync(path.join(MODELS, id), path.join(data, 'models', id), { recursive: true });
    }
  }
  return dir;
}
export const cleanHomes = () => { for (const d of homes.splice(0)) fs.rmSync(d, { recursive: true, force: true }); };

// Starts the app in `dir`. audio: a WAV file for the fake microphone (Chromium's fake capture device), else a beep.
export async function launch(dir, { audio, env = {} } = {}) {
  const args = [...(APP ? [] : [ROOT]), '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    ...(audio ? [`--use-file-for-fake-audio-capture=${audio}%noloop`] : [])];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const app = await _electron.launch({
    executablePath: ELECTRON, args, timeout: 30000,
    env: {
      ...process.env, HOME: dir, XDG_DATA_HOME: path.join(dir, 'share'), XDG_CONFIG_HOME: path.join(dir, 'config'),
      XDG_STATE_HOME: path.join(dir, 'state'), PILOT_APP_DATA: path.join(dir, 'data'), PILOT_APP_NAME: 'Pilot-qa',
      PILOT_CDP_PORTS: process.env.PILOT_E2E_PORTS || '9601,9602', ...env,
    },
  });
  const err = [];
  app.process().stderr.on('data', (d) => err.push(String(d)));
  app.stderr = () => err.join('');
  return app;
}

// The page of one Pilot window (?view=name); waits until it opens.
export async function view(app, name, timeout = 20000) {
  const want = (p) => p.url().includes(`view=${name}`);
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const page = app.windows().find(want);
    if (page) { await page.waitForLoadState('domcontentloaded'); return page; }
    await app.waitForEvent('window', { timeout: Math.max(1, until - Date.now()) }).catch(() => {});
  }
  throw new Error(`the ${name} window did not open`);
}

// The last state or settings event that a window got, read from the core through a fresh renderer hello.
export const hello = (page) => page.evaluate(() => window.pilot.call('hello'));
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// Waits until fn() returns a truthy value.
export async function until(fn, { timeout = 15000, every = 100, what = 'the condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, every));
  }
  throw new Error(`timed out waiting for ${what} (last: ${last?.message ?? JSON.stringify(last)})`);
}

// Closes the app; quits through the main process so the core closes as on a real quit.
export async function quit(app) {
  const proc = app.process();
  await app.evaluate(({ app: a }) => a.quit()).catch(() => {});
  await until(() => proc.exitCode !== null || proc.signalCode !== null, { timeout: 10000, what: 'the app exit' }).catch(() => proc.kill('SIGKILL'));
}
