// The Electron popups window in Chromium (the real page with a fake window.pilot, as appwire.ui.test.js): only the answer
// of a request shows. An action, the text of the agent during a turn, a failed turn and an error make no popup and do
// not even ask for the window. popupScale sizes the text live, and popups false shows nothing. Screenshots go to
// PILOT_SHOTS when it is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { parse } from '../app/ui/i18n.js';
import * as settingsStore from '../src/settings.js';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const settings = (patch = {}) => settingsStore.event({ ...settingsStore.defaults(), ...patch });
const hello = (patch) => ({ view: 'popups', replay: [], push: false, state: null, settings: settings(patch), log: [], loginMethods: [],
  i18n: { setting: 'auto', lang: 'en', dir: 'ltr', strings: parse(fs.readFileSync(path.join(UI, 'i18n', 'en.json'), 'utf8')) } });
const FAKE = (h) => `window.sent = []; window.calls = []; window.listeners = [];
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]); return name === 'hello' ? ${JSON.stringify(h)} : null; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

test('popups window: only the answer shows, popupScale sizes the text live', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const shots = process.env.PILOT_SHOTS;

  async function open(patch) {
    const page = await browser.newPage({ viewport: { width: 536 * 2, height: 520 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(FAKE(hello(patch)));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?view=popups`);
    await page.waitForSelector('.popups', { state: 'attached' });
    return { page, errors, emit: (ev) => page.evaluate((e) => window.emit(e), ev), shows: () => page.evaluate(() => calls.filter((c) => c[0] === 'show').map((c) => c[1])) };
  }

  const main = await open({ popupSeconds: 20 });
  // Events that are not the answer of a request: no card, no request to show the window.
  await main.emit({ ev: 'action', tool: 'key', desktop: 'user', label: 'Press Control+w in Chrome on your screen' });
  await main.emit({ ev: 'action', tool: 'click', desktop: 'user', label: 'Click Save at 812,440' });
  await main.emit({ ev: 'agent_text', text: 'I am looking at the page now.' });
  await main.emit({ ev: 'error', source: 'stt', message: 'The speech service did not answer. Try again.' });
  await main.emit({ ev: 'error', source: 'agent', message: 'The agent did not finish the task.' });
  await main.emit({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 10 });
  await main.emit({ ev: 'done', ok: true, summary: '', ms: 10 });
  assert.equal(await main.page.locator('.pop').count(), 0);
  assert.deepEqual(await main.shows(), []);

  // The answer shows, at the size of popupScale 1.5 (13 px x 1.5), with the text of the summary only.
  const answer = 'Έκλεισα τη σελίδα σύνδεσης.';
  await main.emit({ ev: 'done', ok: true, summary: answer, ms: 10 });
  assert.equal(await main.page.locator('.pop').count(), 1);
  // It types in word by word: the first word shows at once, the whole text within 1.2 s.
  assert.ok(answer.startsWith(await main.page.locator('.pop').innerText()));
  await main.page.waitForFunction((a) => document.querySelector('.pop').innerText === a, answer, { timeout: 2500 });
  assert.equal(await main.page.locator('.pop').innerText(), answer);
  assert.equal(await main.page.locator('.pop .dot').count(), 1, 'the Orb dot, no title and no button');
  assert.equal(await main.page.locator('.pop button').count(), 0);
  assert.deepEqual(await main.shows(), [true]);
  assert.equal(await main.page.locator('.pop').evaluate((e) => getComputedStyle(e).fontSize), '19.5px');
  if (shots) await main.page.screenshot({ path: path.join(shots, 'popup-electron-1.5.png') });
  // A new settings event changes the size at once.
  await main.emit(settings({ popupSeconds: 20, popupScale: 1 }));
  assert.equal(await main.page.locator('.pop').evaluate((e) => getComputedStyle(e).fontSize), '13px');
  if (shots) await main.page.screenshot({ path: path.join(shots, 'popup-electron-1.0.png') });
  await main.emit(settings({ popupSeconds: 20, popupScale: 2 }));
  assert.equal(await main.page.locator('.pop').evaluate((e) => getComputedStyle(e).fontSize), '26px');
  assert.deepEqual(main.errors, []);
  await main.page.close();

  // It stays popupSeconds (2 s) plus 1 s per 15 words (4 words) from the moment it shows, then leaves and the window hides.
  const timed = await open({ popupSeconds: 2 });
  const started = Date.now();
  await timed.emit({ ev: 'done', ok: true, summary: 'Four words in total.', ms: 10 });
  await timed.page.waitForSelector('.pop', { state: 'detached', timeout: 6000 });
  const shownFor = Date.now() - started;
  assert.ok(shownFor >= 2200 && shownFor < 3500, `shown for ${shownFor} ms`);
  assert.deepEqual(await timed.shows(), [true, false]);
  assert.deepEqual(timed.errors, []);
  await timed.page.close();

  // popups false: even the answer stays out.
  const off = await open({ popups: false });
  await off.emit({ ev: 'done', ok: true, summary: 'Done.', ms: 10 });
  assert.equal(await off.page.locator('.pop').count(), 0);
  assert.deepEqual(off.errors, []);
});
