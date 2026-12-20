// The app wiring of the settings, panel and pill pages rendered in Chromium (the real page with a fake window.pilot, as
// i18n.ui.test.js): Check setup lists each check with its fix, History opens from the settings and the panel, the voice
// rows call removeModel and sampleVoice (a Pilot Cloud voice has no Remove), Export downloads the settings file without
// the token, a history clear refills the panel feed, and the pill gives its microphones and records from the chosen one. The pill is the Orb: no text, the state colour,
// a click opens the panel, a drag moves the window.
// Screenshots in dark and light go to PILOT_SHOTS when it is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import { BASIC } from '../app/ui/lib.js';
import * as settingsStore from '../src/settings.js';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const EN = parse(fs.readFileSync(path.join(UI, 'i18n', 'en.json'), 'utf8'));

const values = { ...settingsStore.defaults(), speechEngine: 'cloud', cloudToken: 'secret-token-value', micDevice: 'a'.repeat(64) };
const HELLO = { replay: [], state: { ev: 'state', listening: false, agent: 'idle', mode: 'agent', voice: 'off', peek: false },
  settings: settingsStore.event(values), log: [{ ev: 'log', at: 1, kind: 'you', text: 'open the mail' }, { ev: 'log', at: 2, kind: 'agent', text: 'Done.' }],
  push: true, i18n: { setting: 'auto', lang: 'en', dir: dir('en'), strings: EN } };
const MODELS = [
  { id: 'en_US-a-medium', kind: 'tts', name: 'Anna', lang: 'en', region: 'US', sex: 'female', quality: 'medium', sizeMb: 63, installed: true },
  { id: 'el_GR-b-low', kind: 'tts', name: 'Bia', lang: 'el', region: 'GR', sex: 'female', quality: 'low', sizeMb: 20, installed: false },
];
const CHECKS = [
  { id: 'mic', status: 'ok', text: 'A microphone is there.', fix: '' },
  { id: 'speech', status: 'fail', text: 'The speech model is missing.', fix: 'Open Settings, Voice, and download it.' },
  { id: 'network', status: 'warn', text: 'The network is slow.', fix: 'Check the connection.' },
  { id: 'typing', status: 'fail', text: 'Accessibility and Screen Recording are off.', fix: 'Turn them on.', perms: ['accessibility', 'screen'] },
];
// window.pilot as preload.cjs gives it; each call is kept in window.calls.
const FAKE = (view) => `window.sent = []; window.calls = []; window.listeners = []; window.mics = [];
const replies = { hello: ${JSON.stringify({ ...HELLO, view })}, models: ${JSON.stringify(MODELS)},
  cloudVoices: [{ id: 'EXAVITQu4vr4xnSDxMaL', lang: 'mix', name: 'Sarah', installed: true, cloud: true }],
  doctor: ${JSON.stringify(CHECKS)}, feed: [{ ev: 'log', at: 2, kind: 'agent', text: 'Done.' }] };
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]); return name in replies ? replies[name] : true; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));
navigator.mediaDevices.enumerateDevices = async () => [
  { kind: 'audioinput', deviceId: 'default', label: 'Default' }, { kind: 'audioinput', deviceId: '${'a'.repeat(64)}', label: 'USB mic' },
  { kind: 'audiooutput', deviceId: '${'b'.repeat(64)}', label: 'Speakers' }];
navigator.mediaDevices.getUserMedia = async (c) => { window.asked = c; throw new Error('no device in the test'); };`;

test('app wiring: Check setup, History, voice rows, Export, panel feed after a history clear, mic choice', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}/index.html?view=`;
  const shots = process.env.PILOT_SHOTS;
  const shoot = async (page, name) => {
    if (!shots) return;
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: path.join(shots, `${name}-${scheme}.png`) });
    }
  };
  async function open(view, size) {
    const page = await browser.newPage({ viewport: size, acceptDownloads: true });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(FAKE(view));
    await page.goto(base + view);
    return { page, errors };
  }
  const calls = (page, name) => page.evaluate((n) => window.calls.filter((c) => c[0] === n), name);

  // ---- Settings ----
  const { page: s, errors: sErr } = await open('settings', { width: 460, height: 620 });
  // The basic rows first (lib.js BASIC), no voices; "Advanced settings" shows every row, a search shows all rows, and
  // a hidden window (closed) starts with the basic rows again.
  const shown = () => s.locator('.rows .row[data-key]').evaluateAll((els) => els.map((e) => e.dataset.key));
  await s.waitForSelector('.row[data-key="theme"]');
  assert.deepEqual(await shown(), BASIC.filter((k) => k !== 'providerKey'));
  assert.equal(await s.locator('.row.voice').count(), 0);
  const more = s.locator('.rows > button.more');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await s.getByRole('button', { name: 'Advanced settings' }).click();
  await s.waitForSelector('.row.voice[data-voice="en_US-a-medium"]');
  assert.ok((await shown()).includes('popupSeconds'));
  assert.equal(await more.innerText(), 'Fewer settings');
  await s.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; });
  assert.ok(!(await shown()).includes('popupSeconds'));
  assert.equal(await more.innerText(), 'Advanced settings');
  await s.locator('.search').fill('popup');
  assert.ok((await shown()).includes('popupSeconds'));
  assert.equal(await more.count(), 0);
  await s.locator('.search').fill('');
  await more.click();
  await s.waitForSelector('.row.voice[data-voice="en_US-a-medium"]');
  // Check setup: the failed check first, each with its fix and a status word.
  await s.getByRole('button', { name: 'Check setup' }).click();
  await s.waitForSelector('.checks .row.check');
  assert.deepEqual(await s.locator('.checks .row.check .name span').allInnerTexts(), ['The speech model is missing.', 'Accessibility and Screen Recording are off.', 'The network is slow.', 'A microphone is there.']);
  assert.deepEqual(await s.locator('.checks .row.check .name small').allInnerTexts(), ['Open Settings, Voice, and download it.', 'Turn them on.', 'Check the connection.']);
  assert.deepEqual(await s.locator('.checks .badge').allInnerTexts(), ['Fix', 'Fix', 'Check', 'OK']);
  // Only a permission check has a Fix button: it asks for each permission and opens the page of the first one.
  assert.equal(await s.locator('.checks button.badge').count(), 1);
  await s.locator('.checks button.badge').click();
  await s.waitForFunction(() => window.calls.filter((c) => c[0] === 'fix').length === 2);
  assert.deepEqual(await calls(s, 'fix'), [['fix', 'accessibility', true], ['fix', 'screen', false]]);
  await shoot(s, 'settings-checks');
  // History from the settings.
  await s.locator('.tools').getByRole('button', { name: 'History' }).click();
  assert.deepEqual(await calls(s, 'open'), [['open', 'history']]);
  // Voice rows: a sample and a remove of the installed local voice; the cloud voice has a sample and no Remove.
  await s.locator('.row.voice[data-voice="en_US-a-medium"]').getByRole('button', { name: 'Play sample' }).click();
  await s.locator('.row.voice[data-voice="en_US-a-medium"]').getByRole('button', { name: 'Remove' }).click();
  assert.deepEqual(await calls(s, 'sampleVoice'), [['sampleVoice', 'en_US-a-medium']]);
  assert.deepEqual(await calls(s, 'removeModel'), [['removeModel', 'en_US-a-medium']]);
  const cloud = s.locator('.row.voice[data-voice="EXAVITQu4vr4xnSDxMaL"]');
  assert.deepEqual(await cloud.locator('button').allInnerTexts(), ['Play sample']);
  assert.equal(await cloud.locator('.name small').innerText(), 'Pilot Cloud');
  // Export: a real download of the page; the file has the settings and no token. The notice waits for the app.
  const [download] = await Promise.all([s.waitForEvent('download'), s.getByRole('button', { name: 'Export' }).click()]);
  assert.equal(download.suggestedFilename(), 'pilot-settings.json');
  const file = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  assert.equal(file.pilotSettings, 1);
  assert.equal(file.values.theme, values.theme);
  assert.ok(!('cloudToken' in file.values));
  assert.ok(!JSON.stringify(file).includes('secret-token-value'));
  assert.equal(await s.locator('.notice').isHidden(), true);
  await s.evaluate(() => window.emit({ ev: 'exported', path: '/home/u/Downloads/pilot-settings.json' }));
  assert.equal(await s.locator('.notice').innerText(), EN['settings.exported']);
  await cloud.scrollIntoViewIfNeeded();
  await shoot(s, 'settings-voices');
  assert.deepEqual(sErr, []);

  // ---- Panel ----
  const { page: p, errors: pErr } = await open('panel', { width: 440, height: 420 });
  await p.waitForSelector('.feed .item');
  assert.deepEqual(await p.locator('.feed .item').allInnerTexts(), ['open the mail', 'Done.']);
  await p.getByRole('button', { name: 'History' }).click();
  assert.deepEqual(await calls(p, 'open'), [['open', 'history']]);
  // Quit Pilot: the app call that quits the whole app (main.js CALLS.quit, as Quit in the tray menu).
  await p.getByRole('button', { name: 'Quit Pilot' }).click();
  assert.deepEqual(await calls(p, 'quit'), [['quit']]);
  await p.evaluate(() => window.emit({ ev: 'history_cleared', scope: 'turn', id: '2026-12-16:1', removed: 1 }));
  await p.waitForFunction(() => document.querySelectorAll('.feed .item').length === 1);
  assert.deepEqual(await p.locator('.feed .item').allInnerTexts(), ['Done.']);
  await shoot(p, 'panel');
  // Everything cleared: the empty text comes back.
  await p.evaluate(() => { window.calls.length = 0; });
  await p.evaluate(() => { window.pilot.call = async (n) => { window.calls.push([n]); return n === 'feed' ? [] : true; }; window.emit({ ev: 'history_cleared', scope: 'all', removed: 3 }); });
  await p.waitForSelector('.feed .empty');
  assert.equal(await p.locator('.feed .item').count(), 0);
  assert.deepEqual(pErr, []);

  // ---- Pill ----
  const { page: m, errors: mErr } = await open('pill', { width: 64, height: 40 });
  await m.waitForFunction(() => window.calls.some((c) => c[0] === 'mics'));
  assert.deepEqual(await calls(m, 'mics'), [['mics', [{ id: 'a'.repeat(64), label: 'USB mic' }]]]);
  // Listening records from the chosen microphone, by its exact id.
  await m.evaluate(() => window.emit({ ev: 'state', listening: true, agent: 'idle', mode: 'agent', voice: 'ready', peek: false }));
  await m.waitForFunction(() => window.asked);
  assert.deepEqual((await m.evaluate(() => window.asked)).audio.deviceId, { exact: 'a'.repeat(64) });
  assert.deepEqual(await m.evaluate(() => window.sent.at(-1)), { cmd: 'listen', on: false });
  // The system default gives no deviceId.
  const def = settingsStore.event({ ...values, micDevice: 'default' });
  await m.evaluate((ev) => { window.asked = null; window.emit({ ...ev, ev: 'settings' }); }, def);
  await m.evaluate(() => window.emit({ ev: 'state', listening: true, agent: 'idle', mode: 'agent', voice: 'ready', peek: false }));
  await m.waitForFunction(() => window.asked);
  assert.equal((await m.evaluate(() => window.asked)).audio.deviceId, undefined);

  // The Orb: a 52 x 28 capsule with no text; the state shows in the core colour and the tooltip.
  const orb = m.locator('.pill');
  const box = await orb.boundingBox();
  assert.deepEqual([box.width, box.height], [52, 28]);
  assert.equal((await orb.innerText()).trim(), '', 'the pill has no text');
  assert.equal(await m.locator('.pill button, .pill input, .pill svg').count(), 0, 'no gear, chip or mic button on the pill');
  const stateOf = () => m.evaluate(() => document.querySelector('.pill').dataset.state);
  const core = () => m.evaluate(() => getComputedStyle(document.querySelector('.pill .core')).backgroundColor);
  const send = (ev) => m.evaluate((e) => window.emit(e), ev);
  const idle = { ev: 'state', listening: false, agent: 'idle', mode: 'agent', voice: 'off', peek: false };
  await send(idle);
  assert.equal(await stateOf(), 'idle');
  await m.waitForFunction(() => getComputedStyle(document.querySelector('.pill .core')).backgroundColor === 'rgb(139, 147, 167)');
  await send({ ...idle, listening: true, voice: 'ready' });
  await send({ ev: 'level', rms: 0.3 });
  assert.equal(await stateOf(), 'listening');
  assert.equal(await orb.getAttribute('title'), 'Listening');
  await m.waitForFunction(() => getComputedStyle(document.querySelector('.pill .core')).backgroundColor === 'rgb(255, 90, 95)');
  assert.ok(Number(await orb.evaluate((el) => el.style.getPropertyValue('--level'))) > 0.5, 'the ring follows the mic level');
  await send({ ...idle, agent: 'acting' });
  assert.equal(await stateOf(), 'working');
  assert.equal(await orb.getAttribute('title'), 'Working');
  await m.waitForFunction(() => getComputedStyle(document.querySelector('.pill .core')).backgroundColor === 'rgb(255, 209, 102)');
  await send({ ...idle, agent: 'idle' });
  await send({ ev: 'done', ok: false, summary: 'The agent did not finish the task.', ms: 5 });
  assert.equal(await stateOf(), 'idle', 'a failed turn shows no state');
  await send({ ev: 'done', ok: true, summary: 'Done.', ms: 5 });
  assert.equal(await stateOf(), 'done');
  await m.waitForFunction(() => getComputedStyle(document.querySelector('.pill .core')).backgroundColor === 'rgb(74, 222, 128)');
  await shoot(m, 'pill');
  await m.waitForFunction(() => document.querySelector('.pill').dataset.state === 'idle', null, { timeout: 6000 });

  // A click opens the panel; the right button does nothing; Enter opens it too; a drag moves the window and opens nothing.
  const opened = () => m.evaluate(() => window.calls.filter((c) => c[0] === 'open').length);
  await m.evaluate(() => { window.calls.length = 0; });
  await orb.click({ button: 'right' });
  assert.equal(await opened(), 0);
  await orb.click();
  assert.deepEqual(await calls(m, 'open'), [['open', 'panel']]);
  await orb.focus();
  await m.keyboard.press('Enter');
  assert.equal(await opened(), 2);
  await m.evaluate(() => { window.calls.length = 0; });
  await m.mouse.move(box.x + 26, box.y + 14);
  await m.mouse.down();
  await m.mouse.move(box.x + 60, box.y + 20, { steps: 4 });
  await m.mouse.up();
  const drags = await calls(m, 'drag');
  assert.ok(drags.length > 0 && drags.every((c) => c.length === 3 && Number.isInteger(c[1]) && Number.isInteger(c[2])), 'a drag sends whole-number positions');
  assert.equal(await opened(), 0, 'a drag is not a click');
  assert.deepEqual(mErr, []);
});
