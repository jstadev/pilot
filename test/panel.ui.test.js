// The Electron app window (v7) in Chromium (the real page with a fake window.pilot, as appwire.ui.test.js): the spotlight shows
// only results and the words of the user, the four live capsules change a setting with one tap, All settings turns the same
// panel into a list with help only after a tap on (i), and the answer types in word by word (at once with typingEffect off).
// The helper functions of lib.js and the calls of app/main.js are checked without a browser. Screenshots go to PILOT_SHOTS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import { nextLang, shownWords, stepScale, typingMs, words } from '../app/ui/lib.js';
import * as settingsStore from '../src/settings.js';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const read = (code) => parse(fs.readFileSync(path.join(UI, 'i18n', `${code}.json`), 'utf8'));

test('typing and capsule helpers: 28 ms a word, at most 1.2 s; the language cycle; the popup size steps', () => {
  assert.deepEqual(words('Two words '), ['Two ', 'words ']);
  assert.deepEqual(words(''), []);
  assert.equal(typingMs(1), 28);
  assert.equal(typingMs(10), 280);
  assert.equal(typingMs(500), 1200, 'a long answer stays at 1.2 s');
  assert.equal(shownWords(0, 10), 1, 'the first word shows at once');
  assert.equal(shownWords(140, 10), 5);
  assert.equal(shownWords(99999, 10), 10);
  assert.equal(shownWords(50, 0), 0);
  assert.deepEqual(['el', 'mix', 'auto'].map(nextLang), ['mix', 'auto', 'el']);
  assert.equal(nextLang('fr'), 'el');
  assert.equal(stepScale(1.5, 1), 1.6);
  assert.equal(stepScale(1.2, 1), 1.3, 'no float noise');
  assert.equal(stepScale(2.0, 1), 2.0);
  assert.equal(stepScale(0.8, -1), 0.8);
});

test('main process: the panel resize call takes only the panel and a sane height; the panel closes when it loses the focus', () => {
  const main = fs.readFileSync(new URL('../app/main.js', import.meta.url), 'utf8');
  assert.match(main, /resize: \(view, height\) => \(view === 'panel' && Number\.isFinite\(height\) && height >= 100 && height <= 4000 \?/);
  assert.match(main, /win\.on\('blur'/);
  // The results of the panel come from `done` with ok true and a summary, and nothing else.
  assert.match(main, /ev\.ev === 'done' && ev\.ok === true && ev\.summary\) \{ last\.results\.push/);
});

test('every Greek and English key of the app window is in all 17 language files', () => {
  for (const key of ['panel.copy', 'panel.again', 'panel.back', 'panel.all', 'cap.voice', 'cap.language', 'cap.popup', 'cap.mode', 'cap.on', 'cap.off', 'cap.auto', 'hint.1', 'hint.2', 'hint.3', 'settings.info', 'set.typingEffect']) {
    assert.ok(read('en')[key], key);
    assert.ok(read('el')[key] && (key === 'cap.popup' || /[Α-ω]/.test(read('el')[key])), `el ${key} is Greek`);
  }
  assert.equal(read('el')['panel.typeMessage'], 'Πες ή γράψε στο Pilot…');
  assert.equal(read('en')['panel.typeMessage'], 'Say or type to Pilot…');
});

const hello = (lang, patch = {}, extra = {}) => ({ view: 'panel', replay: [], push: false, loginMethods: [],
  state: { ev: 'state', listening: false, agent: 'idle', mode: 'agent', voice: 'off', peek: false },
  settings: settingsStore.event({ ...settingsStore.defaults(), lang: 'mix', uiLanguage: lang, ...patch }), log: [], results: [],
  i18n: { setting: lang, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } }, ...extra });
const FAKE = (h) => `window.sent = []; window.calls = []; window.listeners = []; window.copied = null;
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]); return name === 'hello' ? ${JSON.stringify(h)} : name === 'models' ? [] : null; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));
Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.copied = t; } } });`;

test('app window: spotlight, results only, live capsules, All settings, typing', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright', timeout: 90000 }, async (t) => {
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
  async function open(h, scheme = 'dark') {
    const page = await browser.newPage({ viewport: { width: 476, height: 620 }, colorScheme: scheme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(FAKE(h));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?view=panel`);
    await page.waitForSelector('.msgcap input');
    return { page, errors, emit: (ev) => page.evaluate((e) => window.emit(e), ev), sent: () => page.evaluate(() => window.sent), calls: (n) => page.evaluate((x) => window.calls.filter((c) => c[0] === x), n) };
  }

  const en = await open(hello('en'));
  const p = en.page;
  assert.equal(await p.locator('.msgcap input').getAttribute('placeholder'), 'Say or type to Pilot…');
  assert.equal(await p.locator('.emptynote').innerText(), 'Your results show here.');
  assert.deepEqual(await p.locator('.cap small').allInnerTexts(), ['Voice reply', 'Language', 'Popup size', 'Mode']);
  const values = async () => (await p.locator('.cap b').allInnerTexts()).map((v) => v.replace(/\s+/g, ''));
  assert.deepEqual(await values(), ['On', 'Greek+English', '−1.5×+', 'Agent']);
  assert.equal(await p.locator('.hint').innerText(), 'You can change Pilot by speaking, for example “make the popup bigger”.');
  // The panel asks the main process for its height.
  await p.waitForFunction(() => window.calls.some((c) => c[0] === 'resize'));
  const asked = (await en.calls('resize')).at(-1)[1];
  assert.ok(Number.isInteger(asked) && asked > 150 && asked < 700, `resize ${asked}`);
  if (shots) await p.screenshot({ path: path.join(shots, 'panel-electron-empty.png') });

  // Only the answer of a request is a result: not an action, the agent's text, an error or a failed or empty answer.
  await en.emit({ ev: 'log', at: 1, kind: 'you', text: 'Close the login page.' });
  await en.emit({ ev: 'action', tool: 'key', desktop: 'user', label: 'Press Control+w in Chrome on your screen' });
  await en.emit({ ev: 'agent_text', text: 'I am looking at the page now.' });
  await en.emit({ ev: 'log', at: 2, kind: 'action', text: 'Press Control+w' });
  await en.emit({ ev: 'log', at: 3, kind: 'error', text: 'The agent did not finish the task.' });
  await en.emit({ ev: 'error', source: 'agent', message: 'The agent did not finish the task.' });
  await en.emit({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 1 });
  await en.emit({ ev: 'done', ok: true, summary: '', ms: 1 });
  assert.equal(await p.locator('.rcard:visible').count(), 0);
  assert.equal(await p.locator('.prev').count(), 0);
  assert.equal(await p.locator('.askline').innerText(), 'Close the login page.');
  assert.doesNotMatch(await p.locator('body').innerText(), /Control\+w|looking at the page|did not finish/);

  // A running request: Stop replaces the mic, a shimmer runs on the card.
  await en.emit({ ev: 'state', listening: false, agent: 'acting', mode: 'agent', voice: 'off', peek: false });
  assert.equal(await p.locator('.round.solid-accent').isVisible(), true);
  assert.equal(await p.locator('.msgcap button[aria-label="Microphone"]').isHidden(), true);
  assert.equal(await p.locator('.rcard.running').count(), 1);
  await p.locator('.round.solid-accent').click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'stop' });
  await en.emit({ ev: 'state', listening: false, agent: 'idle', mode: 'agent', voice: 'off', peek: false });
  assert.equal(await p.locator('.rcard.running').count(), 0);

  // The answer types in word by word, ends complete, and the card has Copy and Run again.
  const first = 'I closed the login page that I opened by mistake. I did not build the retargeting, because it starts new ad costs.';
  await en.emit({ ev: 'done', ok: true, summary: first, ms: 1 });
  const seen = new Set();
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    const text = await p.locator('.rtext').innerText();
    seen.add(text.trim());
    if (text.trim() === first) break;
    await p.waitForTimeout(25);
  }
  assert.equal([...seen].at(-1), first, 'the text ends complete');
  assert.ok(seen.size >= 3, `the text came in steps: ${seen.size}`);
  assert.ok([...seen].slice(0, -1).every((s) => first.startsWith(s)), 'each step is the start of the answer');
  assert.ok(Date.now() - t0 < 2500, 'at most 1.2 s plus the polling');
  assert.equal(await p.locator('.rtext .caret').count(), 0, 'no caret at the end');
  if (shots) await p.screenshot({ path: path.join(shots, 'panel-electron-result.png') });
  await p.getByRole('button', { name: 'Copy' }).click();
  assert.equal(await p.evaluate(() => window.copied), first);
  await p.getByRole('button', { name: 'Run again' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'send', text: 'Close the login page.' });

  // Earlier results: the card has the newest, at most three one-line rows have the others; a tap expands a row.
  for (const text of ['Second answer is long enough to be clipped to one line by the row when it is not open, and it keeps going.', 'Third.', 'Fourth.', 'Fifth.']) {
    await en.emit({ ev: 'log', at: 9, kind: 'typed', text: `ask ${text.slice(0, 6)}` });
    await en.emit({ ev: 'done', ok: true, summary: text, ms: 1 });
  }
  await p.waitForFunction(() => document.querySelector('.rtext').innerText.trim() === 'Fifth.');
  assert.deepEqual(await p.locator('.prev').allInnerTexts(), ['Fourth.', 'Third.', 'Second answer is long enough to be clipped to one line by the row when it is not open, and it keeps going.']);
  const row = p.locator('.prev').last();
  const closed = (await row.boundingBox()).height;
  await row.click();
  assert.ok((await row.boundingBox()).height > closed, 'a tap expands the row');
  if (shots) await p.screenshot({ path: path.join(shots, 'panel-electron-rows.png') });

  // The live capsules: one tap each.
  await en.page.locator('.cap', { hasText: 'Voice reply' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'set', key: 'voiceReply', value: false });
  await p.locator('.cap', { hasText: 'Language' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'set', key: 'lang', value: 'auto' }, 'Greek and English goes to Auto');
  await p.locator('.cap i', { hasText: '+' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'set', key: 'popupScale', value: 1.6 });
  await p.locator('.cap i', { hasText: '−' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'set', key: 'popupScale', value: 1.4 });
  await p.locator('.cap', { hasText: 'Mode' }).click();
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'mode', mode: 'dictate' });
  // The settings event brings the new values into the capsules.
  await en.emit(settingsStore.event({ ...settingsStore.defaults(), uiLanguage: 'en', lang: 'el', voiceReply: false, popupScale: 1.6 }));
  assert.deepEqual(await values(), ['Off', 'Greek', '−1.6×+', 'Agent']);
  // A long press lists every language.
  await p.locator('.cap', { hasText: 'Language' }).dispatchEvent('pointerdown');
  await p.waitForSelector('.langlist:not([hidden])');
  assert.ok((await p.locator('.langlist li').count()) > 10);
  await p.locator('.langlist li', { hasText: 'German' }).dispatchEvent('mousedown');
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'set', key: 'lang', value: 'de' });
  await p.waitForSelector('.langlist', { state: 'hidden' });

  // The message capsule sends text on Enter; Esc closes the panel.
  await p.locator('.msgcap input').fill('open the mail');
  await p.keyboard.press('Enter');
  assert.deepEqual((await en.sent()).at(-1), { cmd: 'send', text: 'open the mail' });
  await p.keyboard.press('Escape');
  assert.deepEqual((await en.calls('close')).length, 1);

  // All settings: the same panel; rows are glass; help only after a tap on (i); no native select; Back returns.
  await p.getByRole('button', { name: 'All settings' }).click();
  await p.waitForSelector('.pane .row[data-key="theme"]');
  assert.equal(await p.locator('.msgcap').isHidden(), true);
  assert.equal(await p.locator('select').count(), 0, 'no native select');
  const help = p.locator('.pane .row[data-key="theme"] .name small');
  assert.equal(await help.isVisible(), false, 'help is hidden until a tap');
  await p.locator('.pane .row[data-key="theme"] .info').click();
  assert.equal(await help.isVisible(), true);
  assert.match(await help.innerText(), /light or dark/);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.rows')).scrollbarWidth), 'none', 'no visible scrollbar');
  await p.locator('.pane .search').fill('popup');
  assert.ok((await p.locator('.pane .row[data-key]').count()) >= 3);
  await p.locator('.pane .row[data-key="popupScale"]').getByRole('button', { name: /More/ }).click();
  assert.equal((await en.sent()).at(-1).key, 'popupScale');
  await p.locator('.pane .search').fill('');
  if (shots) await p.screenshot({ path: path.join(shots, 'panel-electron-settings.png') });
  await p.getByRole('button', { name: 'Back' }).click();
  await p.waitForSelector('.msgcap input', { state: 'visible' });
  assert.equal(await p.locator('.pane').isHidden(), true);
  assert.deepEqual(en.errors, []);
  await p.close();

  // typingEffect off: the whole text at once.
  const off = await open(hello('en', { typingEffect: false }));
  await off.emit({ ev: 'done', ok: true, summary: first, ms: 1 });
  assert.equal((await off.page.locator('.rtext').innerText()).trim(), first, 'no effect: whole text at once');
  assert.equal(await off.page.locator('.rtext .caret').count(), 0);
  assert.deepEqual(off.errors, []);
  await off.page.close();

  // Reduced motion on the system: the same.
  const calm = await browser.newPage({ viewport: { width: 476, height: 620 }, reducedMotion: 'reduce' });
  await calm.addInitScript(FAKE(hello('en')));
  await calm.goto(`http://127.0.0.1:${server.address().port}/index.html?view=panel`);
  await calm.waitForSelector('.msgcap input');
  await calm.evaluate((ev) => window.emit(ev), { ev: 'done', ok: true, summary: first, ms: 1 });
  assert.equal((await calm.locator('.rtext').innerText()).trim(), first);
  await calm.close();

  // Greek: placeholder, captions and hint in Greek; light theme too.
  const el = await open(hello('el', { lang: 'el' }), 'light');
  assert.equal(await el.page.locator('.msgcap input').getAttribute('placeholder'), 'Πες ή γράψε στο Pilot…');
  assert.deepEqual(await el.page.locator('.cap small').allInnerTexts(), ['Φωνή', 'Γλώσσα', 'Pop-up', 'Λειτουργία']);
  assert.match(await el.page.locator('.hint').innerText(), /κάνε το pop-up μεγαλύτερο/);
  await el.emit({ ev: 'done', ok: true, summary: 'Έκλεισα τη σελίδα σύνδεσης.', ms: 1 });
  await el.page.waitForFunction(() => document.querySelector('.rtext').innerText.trim() === 'Έκλεισα τη σελίδα σύνδεσης.');
  if (shots) await el.page.screenshot({ path: path.join(shots, 'panel-electron-greek-light.png') });
  assert.deepEqual(el.errors, []);
});
