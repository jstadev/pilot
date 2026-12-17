// The macOS permissions step of the first run, rendered in Chromium with a fake window.pilot (as providers.ui.test.js):
// one Allow button per permission that is off, microphone first and Screen Recording last, the rows follow the system
// without a click, the step is skipped when all are on, and no step on Linux. Screenshots go to PILOT_SHOTS when it is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import * as settingsStore from '../src/settings.js';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const read = (code) => parse(fs.readFileSync(path.join(UI, 'i18n', `${code}.json`), 'utf8'));
const hello = (platform, lang = 'en') => ({ view: 'firstrun', replay: [], state: null, log: [], push: true, platform,
  settings: settingsStore.event({ ...settingsStore.defaults(), uiLanguage: lang }), loginMethods: ['subscription', 'apiKey'],
  i18n: { setting: lang, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } } });
// The system as the app reads it: `perms` (the test changes it, as the user does in System Settings).
const FAKE = (perms) => `window.calls = []; window.listeners = [];
window.perms = ${JSON.stringify(perms)};
window.pilot = { send() {}, onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]);
    if (name === 'hello') return JSON.parse(sessionStorage.hello);
    if (name === 'loginStatus') return { signedIn: true, method: 'subscription' };
    if (name === 'ensureAgent') return true;
    if (name === 'models') return [];
    if (name === 'permissions') return perms.map((p) => ({ ...p }));
    if (name === 'fix') {
      const p = perms.find((x) => x.id === args[0]);
      // The microphone: the system dialog, and the user clicks Allow. The others: their settings page opens.
      if (p.ask) { p.ask = false; p.granted = true; return true; }
      return { opened: true };
    }
    return null; } };`;

test('first run: the macOS permissions step', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}/index.html`;
  const OFF = [{ id: 'accessibility', granted: false, ask: false }, { id: 'screen', granted: false, ask: false }, { id: 'microphone', granted: false, ask: true }];

  async function toStep(platform, perms, lang = 'en') {
    const page = await browser.newPage({ viewport: { width: 520, height: 680 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(`sessionStorage.hello ??= ${JSON.stringify(JSON.stringify(hello(platform, lang)))};\n${FAKE(perms)}`);
    await page.goto(`${base}?view=firstrun`);
    const next = page.locator('.step .bar .primary');
    await page.locator('.msg.good').waitFor(); // signed in
    await next.click();
    await page.getByText(read(lang)['first.speechModels'], { exact: true }).waitFor();
    await next.click();
    return { page, errors };
  }

  await t.test('all off: three rows in order, Allow asks or opens the page, the rows follow the system', async () => {
    const { page, errors } = await toStep('darwin', OFF);
    await page.getByText('Permissions', { exact: true }).waitFor();
    assert.equal(await page.locator('.steps span').count(), 4);
    const names = () => page.locator('.perms .row .name span').allInnerTexts();
    assert.deepEqual(await names(), ['1. Microphone', '2. Accessibility', '3. Screen Recording']);
    // Only the first open row has the primary button.
    assert.equal(await page.locator('.perms .row button.primary').count(), 1);
    await page.locator('.perms .row').nth(0).getByRole('button', { name: 'Allow' }).click();
    await page.locator('.perms .row').nth(0).getByText('Allowed', { exact: true }).waitFor();
    await page.locator('.perms .row').nth(1).getByRole('button', { name: 'Allow' }).click();
    await page.getByText('In the window that opens, turn on Pilot. This page updates by itself.').waitFor();
    if (process.env.PILOT_SHOTS) await page.screenshot({ path: path.join(process.env.PILOT_SHOTS, 'permissions-en.png') });
    // The user turns Accessibility on in System Settings: the row changes with no click in Pilot.
    await page.evaluate(() => { perms.find((p) => p.id === 'accessibility').granted = true; });
    await page.locator('.perms .row').nth(1).getByText('Allowed', { exact: true }).waitFor({ timeout: 5000 });
    await page.locator('.perms .row').nth(2).getByRole('button', { name: 'Allow' }).click();
    await page.getByText(/click Quit & Reopen/).waitFor();
    await page.evaluate(() => { perms.find((p) => p.id === 'screen').granted = true; });
    await page.getByText('All permissions are on.', { exact: true }).waitFor({ timeout: 5000 });
    const fixes = await page.evaluate(() => calls.filter((c) => c[0] === 'fix').map((c) => c.slice(1)));
    assert.deepEqual(fixes, [['microphone', true], ['accessibility', true], ['screen', true]]);
    await page.locator('.step .bar .primary').click();
    await page.getByText('Microphone', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('all on: the step is skipped; Linux has no step', async () => {
    for (const [platform, perms, bars] of [['darwin', OFF.map((p) => ({ ...p, granted: true, ask: false })), 4], ['linux', [], 3]]) {
      const { page, errors } = await toStep(platform, perms);
      await page.getByText('Microphone', { exact: true }).waitFor();
      assert.equal(await page.locator('.perms').count(), 0, platform);
      assert.equal(await page.locator('.steps span').count(), bars, platform);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });

  await t.test('Greek and Arabic render the step', async () => {
    for (const lang of ['el', 'ar']) {
      const { page, errors } = await toStep('darwin', OFF, lang);
      await page.getByText(read(lang)['first.permissions'], { exact: true }).waitFor();
      assert.equal(await page.locator('.perms .row').count(), 3);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
});
