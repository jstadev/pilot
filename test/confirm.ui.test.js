// The confirmation pill rendered in Chromium (app/ui/confirm.js, the real page with a fake window.pilot): its text,
// Enter and Space never allow, a pointer click or Alt+A after 0.5 s does, Escape denies, Escape twice stops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

// window.pilot of preload.cjs: send() records, onEvent() keeps the listeners, call() answers hello.
const FAKE = `window.sent = []; window.listeners = [];
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name) => name === 'hello' ? { state: null, settings: null, replay: [] } : null };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

test('confirm pill: plain text, no allow by Enter or Space, click and Alt+A allow, Escape denies, double Escape stops', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 44 } });
  await page.addInitScript(FAKE);
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html?view=pill`);
  await page.waitForFunction(() => window.listeners.length > 0);
  const id = 'ab'.repeat(16);
  const ask = (n) => page.evaluate(([id, n]) => window.emit({ ev: 'confirm', id, risk: 'send', text: `The agent wants to click "Send" on mail.example.com. It can send a message or a form. ${n}` }), [id, n]);
  const sent = () => page.evaluate(() => window.sent.filter((m) => m.cmd !== 'listen'));
  const shown = () => page.locator('.confirm').count();

  await ask(1);
  const t0 = Date.now();
  assert.equal(await page.locator('.confirm-text').innerText(), 'Click "Send" on mail.example.com?');
  assert.equal(await page.locator('.confirm-risk').innerText(), 'SEND');
  assert.match(await page.locator('.confirm').getAttribute('aria-label'), /^The agent wants to click "Send"/);
  // Too early: a click right when the pill shows does nothing.
  await page.locator('.confirm-allow').click({ force: true });
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(await sent(), []);
  await page.waitForTimeout(550);
  // Enter and Space on the focused Allow button never allow.
  await page.locator('.confirm-allow').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  assert.deepEqual(await sent(), []);
  assert.equal(await shown(), 1);
  await page.locator('.confirm-allow').click();
  assert.deepEqual(await sent(), [{ cmd: 'confirm', id, allow: true }]);
  assert.equal(await shown(), 0);

  // Alt+A allows once armed.
  await ask(2);
  await page.waitForTimeout(550);
  await page.keyboard.press('Alt+a');
  assert.deepEqual((await sent()).at(-1), { cmd: 'confirm', id, allow: true });

  // Escape denies; a second Escape within 1 s is the kill switch.
  await ask(3);
  await page.keyboard.press('Escape');
  assert.deepEqual((await sent()).at(-1), { cmd: 'confirm', id, allow: false });
  await page.keyboard.press('Escape');
  assert.deepEqual((await sent()).at(-1), { cmd: 'stop' });

  // confirmed from another client hides it; a bad event is dropped.
  await ask(4);
  await page.evaluate((id) => window.emit({ ev: 'confirmed', id, allow: false, why: 'timeout' }), id);
  assert.equal(await shown(), 0);
  await page.evaluate(() => window.emit({ ev: 'confirm', id: 'x', risk: 'send', text: 'bad id' }));
  await page.evaluate(() => window.emit({ ev: 'confirm', id: 'cd'.repeat(16), risk: 'nuke', text: 'bad risk' }));
  assert.equal(await shown(), 0);
});
