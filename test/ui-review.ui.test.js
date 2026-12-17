// Round 6 UI review (app/ui and shell): text from the agent, a device or a server shows as plain text in every QML
// Text; long words wrap in the panel feed and the popups; the confirmation pill speaks the UI language and mirrors in
// Arabic; toggle buttons say whether they are on; the pill text opens the panel with Enter and Space. The pages run in
// Chromium with a fake window.pilot, as appwire.ui.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import * as settingsStore from '../src/settings.js';

// QML Text renders text that looks like HTML as rich text (Text.AutoText): a microphone name such as
// <img src="http://host/x"> would load that image. Each Text { } block with a text binding that is not a plain string
// literal must set textFormat: Text.PlainText.
test('every QML Text that shows a bound value sets textFormat: Text.PlainText', () => {
  const bad = [];
  for (const name of fs.readdirSync('shell').filter((f) => f.endsWith('.qml'))) {
    const src = fs.readFileSync(path.join('shell', name), 'utf8');
    for (const m of src.matchAll(/(^|\n)([ \t]*)Text\s*\{/g)) {
      let depth = 0, i = m.index + m[0].length - 1, end = i;
      for (; end < src.length; end++) { if (src[end] === '{') depth++; else if (src[end] === '}' && --depth === 0) break; }
      // Only the block's own lines (one level deep), not nested items.
      const own = src.slice(i + 1, end).split('\n').filter((l) => l.startsWith(m[2] + '  ') && !l.startsWith(m[2] + '   '));
      const text = own.find((l) => /^\s*text:/.test(l));
      if (!text || /^\s*text:\s*("[^"]*"|qsTr\("[^"]*"\))\s*$/.test(text)) continue;
      if (!own.some((l) => /^\s*textFormat:\s*Text\.PlainText\s*$/.test(l))) bad.push(`${name}: ${text.trim()}`);
    }
  }
  assert.deepEqual(bad, []);
});

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const read = (code) => parse(fs.readFileSync(path.join(UI, 'i18n', `${code}.json`), 'utf8'));
const LONG = 'https://example.com/' + 'a'.repeat(400);
const hello = (lang, view) => ({ view, replay: [], push: false, loginMethods: ['apiKey'],
  state: { ev: 'state', listening: false, agent: 'idle', mode: 'dictate', voice: 'off', peek: true },
  settings: settingsStore.event(settingsStore.defaults()), log: [{ ev: 'log', at: 1, kind: 'claude', text: LONG }],
  i18n: { setting: lang, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } } });
const FAKE = (h) => `window.sent = []; window.calls = []; window.listeners = [];
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]); return name === 'hello' ? ${JSON.stringify(h)} : null; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

test('UI review: long words wrap, confirm pill in Greek and Arabic, pressed states, Space on the pill text', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const open = async (view, lang, size = [420, 560]) => {
    const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(FAKE(hello(lang, view)));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?view=${view}`);
    await page.waitForFunction(() => document.getElementById('root').children.length > 0);
    return { page, errors };
  };
  const wide = (page, sel) => page.locator(sel).evaluate((el) => el.scrollWidth - el.clientWidth);

  // A long address in the feed and in an answer popup wraps: no side scroll, no text cut off.
  const panel = await open('panel', 'el');
  assert.equal(await wide(panel.page, '.feed'), 0);
  // Mode, mic and peek buttons say which one is on.
  assert.deepEqual(await panel.page.locator('.seg button').evaluateAll((b) => b.map((x) => x.getAttribute('aria-pressed'))), ['false', 'true']);
  assert.equal(await panel.page.locator(`button[aria-label="${read('el')['panel.peek']}"]`).getAttribute('aria-pressed'), 'true');
  assert.equal(await panel.page.locator(`.bar button[aria-label="${read('el')['pill.toggle']}"]`).getAttribute('aria-pressed'), 'false');
  // The confirmation pill in Greek.
  await panel.page.evaluate(() => window.emit({ ev: 'confirm', id: 'ab'.repeat(16), risk: 'pay', text: 'The agent wants to click "Pay" on shop.example.com.' }));
  assert.equal(await panel.page.locator('.confirm-deny').innerText(), 'Άρνηση');
  assert.equal(await panel.page.locator('.confirm-allow').innerText(), 'Αποδοχή');
  assert.equal(await panel.page.locator('.confirm-allow').getAttribute('title'), 'Κάντε κλικ ή πατήστε Alt+A');
  assert.equal(await panel.page.locator('.confirm-risk').innerText(), 'ΠΛΗΡΩΜΗ');
  assert.deepEqual(panel.errors, []);
  await panel.page.close();

  const pops = await open('popups', 'en');
  await pops.page.evaluate((text) => window.emit({ ev: 'done', ok: true, summary: text }), LONG);
  assert.equal(await wide(pops.page, '.pop.answer'), 0);
  await pops.page.close();

  // Arabic: the buttons of the panel's confirmation sit at the start of the line, which is the left in RTL.
  const ar = await open('panel', 'ar');
  await ar.page.evaluate(() => window.emit({ ev: 'confirm', id: 'cd'.repeat(16), risk: 'delete', text: 'The agent wants to delete 3 files.' }));
  assert.equal(await ar.page.locator('.confirm-deny').innerText(), 'رفض');
  const box = await ar.page.locator('.confirm').boundingBox(), acts = await ar.page.locator('.confirm-actions').boundingBox();
  assert.ok(acts.x - box.x < 30, `actions start at ${acts.x - box.x}px from the left edge`);
  await ar.page.close();

  // Pill: the text opens the panel with Enter and with Space; the mic says it is off.
  const pill = await open('pill', 'en', [360, 48]);
  assert.equal(await pill.page.locator('.mic').getAttribute('aria-pressed'), 'false');
  await pill.page.locator('.pill .text').focus();
  await pill.page.keyboard.press('Space');
  await pill.page.keyboard.press('Enter');
  assert.deepEqual(await pill.page.evaluate(() => calls.filter((c) => c[0] === 'open')), [['open', 'panel'], ['open', 'panel']]);
  await pill.page.close();

  // First run: the provider buttons say which one is chosen.
  const first = await open('firstrun', 'en', [520, 560]);
  await first.page.waitForSelector('.seg button');
  assert.deepEqual(await first.page.locator('.seg button').evaluateAll((b) => b.map((x) => [x.textContent, x.getAttribute('aria-pressed')])), [['Claude', 'true'], ['ChatGPT', 'false']]);
  await first.page.close();
});
