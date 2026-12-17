// The settings window rendered in Chromium in French and Arabic (the real page with a fake window.pilot, as
// confirm.ui.test.js): labels, help, groups and choices in the language, lang and dir on <html>, Arabic right to left,
// and a reload when uiLanguage changes. Screenshots go to PILOT_SHOTS when it is set.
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

// hello as app/main.js sends it: the strings of the language over English.
const hello = (setting, lang) => {
  const values = { ...settingsStore.defaults(), uiLanguage: setting };
  return { view: 'settings', replay: [], state: null, settings: settingsStore.event(values), log: [], push: true,
    i18n: { setting, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } } };
};
const FAKE = `window.sent = []; window.listeners = []; sessionStorage.loads = Number(sessionStorage.loads ?? 0) + 1;
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name) => name === 'hello' ? JSON.parse(sessionStorage.hello) : name === 'models' ? [] : null };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

test('settings window in French and Arabic: translated rows, lang and dir, reload on a uiLanguage change', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${server.address().port}/index.html?view=settings`;
  const shots = process.env.PILOT_SHOTS;

  async function open(setting, lang) {
    const page = await browser.newPage({ viewport: { width: 460, height: 620 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(`sessionStorage.hello ??= ${JSON.stringify(JSON.stringify(hello(setting, lang)))};\n${FAKE}`);
    await page.goto(url);
    // uiLanguage and most rows show after "Advanced settings" (lib.js BASIC).
    await page.click('.rows > button.more');
    await page.waitForSelector('.row[data-key="uiLanguage"]');
    if (shots) await page.screenshot({ path: path.join(shots, `settings-${lang}.png`) });
    return { page, errors };
  }
  const text = (page, sel) => page.locator(sel).first().innerText();

  const fr = await open('fr', 'fr');
  assert.equal(await fr.page.evaluate(() => document.documentElement.lang), 'fr');
  assert.equal(await fr.page.evaluate(() => document.documentElement.dir), 'ltr');
  assert.equal(await text(fr.page, '.head h1'), 'Réglages');
  assert.equal(await text(fr.page, '.row[data-key="theme"] .name span'), 'Thème');
  assert.equal(await text(fr.page, '.row[data-key="dictationStyle"] .name span'), 'Style de dictée');
  assert.equal(await text(fr.page, '.row[data-key="theme"] .dd span'), 'Comme le système');
  assert.equal(await fr.page.locator('section.group h2').first().innerText(), 'GÉNÉRAL');
  assert.equal(await text(fr.page, '.row[data-key="autoUpdate"] .name span'), 'Rechercher des mises à jour');
  assert.equal(await fr.page.locator('.search').getAttribute('placeholder'), 'Rechercher un réglage');
  assert.equal(await text(fr.page, '.foot button'), 'Importer');
  // The search finds the French and the English words.
  await fr.page.fill('.search', 'dictée');
  assert.deepEqual(await fr.page.locator('.row[data-key]').evaluateAll((r) => r.map((x) => x.dataset.key)), ['dictationStyle']);
  await fr.page.fill('.search', 'dictation style');
  assert.deepEqual(await fr.page.locator('.row[data-key]').evaluateAll((r) => r.map((x) => x.dataset.key)), ['dictationStyle']);
  await fr.page.fill('.search', '');
  // A choice list opens with the French labels.
  await fr.page.locator('.row[data-key="dictationStyle"] .dd').click();
  assert.deepEqual(await fr.page.locator('.ddlist li').allInnerTexts(),
    ['Propre (sans hésitations, ponctuation dictée)', 'Exactement comme dit', 'Retouché par l\'agent (grammaire seulement)']);
  await fr.page.keyboard.press('Escape');
  assert.deepEqual(fr.errors, []);

  // A new uiLanguage in a settings event reloads the page; the same one does not.
  const loads = () => fr.page.evaluate(() => Number(sessionStorage.loads));
  assert.equal(await loads(), 1);
  await fr.page.evaluate((ev) => window.emit(ev), hello('fr', 'fr').settings);
  assert.equal(await loads(), 1);
  // The main process has the German strings when the page asks again.
  const de = hello('de', 'de');
  await fr.page.evaluate((h) => { sessionStorage.hello = JSON.stringify(h); }, de);
  await Promise.all([fr.page.waitForEvent('load'), fr.page.evaluate((ev) => window.emit(ev), de.settings)]);
  await fr.page.click('.rows > button.more');
  await fr.page.waitForSelector('.row[data-key="uiLanguage"]');
  assert.equal(await loads(), 2);
  assert.equal(await text(fr.page, '.head h1'), 'Einstellungen');
  await fr.page.close();

  const ar = await open('ar', 'ar');
  assert.equal(await ar.page.evaluate(() => document.documentElement.lang), 'ar');
  assert.equal(await ar.page.evaluate(() => document.documentElement.dir), 'rtl');
  assert.equal(await text(ar.page, '.row[data-key="micDevice"] .name span'), 'الميكروفون');
  assert.equal(await text(ar.page, '.row[data-key="addressCheck"] .name span'), 'الكلام الموجّه إلى Pilot فقط');
  // Right to left: the label column is on the right of its control, the toggle knob starts on the right.
  const box = async (sel) => ar.page.locator(sel).first().boundingBox();
  const name = await box('.row[data-key="memory"] .name'), ctl = await box('.row[data-key="memory"] .ctl');
  assert.ok(name.x > ctl.x, `name ${name.x} right of control ${ctl.x}`);
  const knob = await ar.page.locator('.row[data-key="memory"] .toggle').evaluate((b) => getComputedStyle(b, '::after').right);
  assert.equal(knob, '19px');
  assert.equal(await ar.page.locator('.row[data-key="keys.talk"] .keyrec').evaluate((b) => getComputedStyle(b).direction), 'ltr');
  assert.deepEqual(ar.errors, []);
  await ar.page.close();
});
