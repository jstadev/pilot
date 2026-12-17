// The provider choice of the settings window and the first run, rendered in Chromium with a fake window.pilot (as
// i18n.ui.test.js): the grouped picker by keyboard, the key field (the key never in the DOM after a save), the server
// address, the model list with its errors in plain words, server text as plain text, and the en, el and ar renders.
// Screenshots go to PILOT_SHOTS when it is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import { CATALOG } from '../src/providers/catalog.js';
import * as settingsStore from '../src/settings.js';

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const read = (code) => parse(fs.readFileSync(path.join(UI, 'i18n', `${code}.json`), 'utf8'));
const KEY = 'sk-or-v1-SECRETKEY0123456789';

// The settings event as the keys lane sends it (common brief): every catalog id as a choice, the catalog, the keys.
function event(values, keys = {}) {
  const ev = settingsStore.event({ ...settingsStore.defaults(), ...values });
  return { ...ev, values: { ...ev.values, ...values }, options: { ...ev.options, provider: CATALOG.map((p) => ({ value: p.id, label: p.name })), model: [] },
    providers: CATALOG, keys };
}
const hello = (view, lang, values, keys) => ({ view, replay: [], state: null, settings: event({ ...values, uiLanguage: lang }, keys), log: [], push: true,
  loginMethods: ['subscription', 'apiKey'], i18n: { setting: lang, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } } });
// The bridge: every call is recorded; `replies` (set by the test) answers models, login and logout.
const FAKE = `window.sent = []; window.calls = []; window.listeners = [];
window.replies = { models: { models: [{ id: 'openai/gpt-5', label: 'GPT-5' }, { id: 'meta/llama-4', label: 'Llama 4' }] }, login: { signedIn: true, method: 'apiKey' }, logout: { signedIn: false } };
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]);
    if (name === 'hello') return JSON.parse(sessionStorage.hello);
    if (name === 'models') return args.length ? replies.models : [];
    if (name === 'loginStatus') return { signedIn: false, method: null };
    return replies[name] ?? null; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

test('provider choice: settings and first run in en, el and ar', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}/index.html`;
  const shots = process.env.PILOT_SHOTS;

  async function open(view, lang, values, keys, wait) {
    const page = await browser.newPage({ viewport: { width: 520, height: 680 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(`sessionStorage.hello ??= ${JSON.stringify(JSON.stringify(hello(view, lang, values, keys)))};\n${FAKE}`);
    await page.goto(`${base}?view=${view}`);
    await page.waitForSelector(wait);
    return { page, errors, shot: (name) => shots && page.screenshot({ path: path.join(shots, `providers-${name}.png`) }) };
  }
  const calls = (page, name) => page.evaluate((n) => calls.filter((c) => c[0] === n), name);
  const sets = (page) => page.evaluate(() => sent.filter((m) => m.cmd === 'set'));
  // A settings event with new values, as the daemon broadcasts after a set.
  // The UI language stays, else the page loads again (app.js deliver).
  const emit = async (page, values, keys) => {
    const uiLanguage = await page.evaluate(() => JSON.parse(sessionStorage.hello).i18n.setting);
    await page.evaluate((ev) => emit(ev), event({ ...values, uiLanguage }, keys));
  };

  await t.test('settings in English: grouped picker by keyboard only', async () => {
    const { page, errors, shot } = await open('settings', 'en', { provider: 'claude' }, {}, '.row[data-key="provider"]');
    const dd = page.locator('.row[data-key="provider"] .dd');
    assert.equal(await dd.innerText(), 'Anthropic (Claude)');
    await dd.focus();
    await page.keyboard.press('ArrowDown');
    assert.deepEqual(await page.locator('.ddlist li.ddgroup').allInnerTexts(), ['SUBSCRIPTION', 'CLOUD API', 'ON THIS COMPUTER', 'OTHER']);
    assert.deepEqual(await page.locator('.ddlist li[role=option]').allInnerTexts(), CATALOG.map((p) => p.name));
    assert.equal(await page.locator('.ddlist li[role=presentation]').count(), 4, 'headings are not options');
    await shot('picker-en');
    // Down 9 times from Anthropic: past the headings to Ollama (the first of "On this computer"), then Enter.
    for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('.ddlist li.at').innerText(), 'Ollama');
    await page.keyboard.press('Enter');
    assert.deepEqual(await sets(page), [{ cmd: 'set', key: 'provider', value: 'ollama' }]);
    assert.equal(await page.evaluate(() => document.activeElement.className), 'dd', 'focus stays on the picker');
    // Escape closes an open list without a pick.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.ddlist').count(), 0);
    assert.equal((await sets(page)).length, 1);
    // A subscription provider: key row with "Get a key", no server address, the fixed model row of the schema.
    assert.equal(await page.locator('.row[data-key="baseUrl"]').count(), 0);
    assert.equal(await page.locator('.row[data-key="apiKey"] a').innerText(), 'Get a key');
    await page.locator('.row[data-key="apiKey"] a').click();
    assert.deepEqual(await calls(page, 'openKeyPage'), [['openKeyPage', 'claude']]);
    assert.equal(await page.locator('.row[data-key="model"] .dd').count(), 1);
    assert.equal(await page.locator('.row[data-key="model"] input').count(), 0);
    assert.deepEqual(errors, []);
  });

  await t.test('settings: key saved, never shown, removed; models load after the save', async () => {
    const { page, errors, shot } = await open('settings', 'en', { provider: 'openrouter', model: 'openai/gpt-5' }, {}, '.row[data-key="apiKey"]');
    // No key yet: the model row says so in plain words and asks the server nothing.
    assert.equal(await page.locator('.row[data-key="model"] [role=status]').innerText(), 'Save a key for OpenRouter first.');
    assert.deepEqual(await calls(page, 'models'), [['models']], 'only the voice list');
    const input = page.locator('.row[data-key="apiKey"] input');
    assert.equal(await input.getAttribute('type'), 'password');
    // A short key never leaves the page.
    await input.fill('short');
    await input.press('Enter');
    assert.equal(await page.locator('.notice').innerText(), 'This key is not valid. Paste the whole key.');
    assert.deepEqual(await calls(page, 'login'), []);
    await input.fill(KEY);
    await input.press('Enter');
    await page.waitForSelector('.row[data-key="apiKey"] .dim');
    assert.deepEqual(await calls(page, 'login'), [['login', 'openrouter', { method: 'apiKey', apiKey: KEY }]]);
    assert.equal(await page.locator('.row[data-key="apiKey"] .dim').innerText(), 'Key saved');
    assert.equal(await page.locator('.row[data-key="apiKey"] input').count(), 0);
    // The key is in no node, attribute or field value.
    const dom = await page.evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map((i) => i.value).join(' '));
    assert.ok(!dom.includes(KEY) && !dom.includes('SECRETKEY'), 'the key is not in the DOM');
    // The models come from the server now: a list with the set model, Refresh and a free name field.
    await page.waitForSelector('.row[data-key="model"] .dd');
    assert.deepEqual((await calls(page, 'models')).slice(1), [['models', 'openrouter']]);
    assert.equal(await page.locator('.row[data-key="model"] .dd').innerText(), 'GPT-5');
    await page.locator('.row[data-key="model"] .dd').click();
    assert.deepEqual(await page.locator('.ddlist li').allInnerTexts(), ['GPT-5', 'Llama 4']);
    await page.locator('.ddlist li', { hasText: 'Llama 4' }).click();
    assert.deepEqual((await sets(page)).at(-1), { cmd: 'set', key: 'model', value: 'meta/llama-4' });
    await shot('key-saved-en');
    // The free field takes any model name of the allowed form; another form gets a plain error and no set.
    const name = page.locator('.row[data-key="model"] input');
    await name.fill('bad model!');
    await name.press('Enter');
    assert.match(await page.locator('.notice').innerText(), /^Type a model name of 1 to 200/);
    await name.fill('mistralai/mixtral-8x22b');
    await name.press('Enter');
    assert.deepEqual((await sets(page)).at(-1), { cmd: 'set', key: 'model', value: 'mistralai/mixtral-8x22b' });
    // Remove: logout, then the empty password field again.
    await page.locator('.row[data-key="apiKey"] button', { hasText: 'Remove' }).click();
    await page.waitForSelector('.row[data-key="apiKey"] input[type=password]');
    assert.deepEqual(await calls(page, 'logout'), [['logout', 'openrouter']]);
    // The keys of a settings event are the truth of the core.
    await emit(page, { provider: 'openrouter', model: 'openai/gpt-5' }, { openrouter: true });
    assert.equal(await page.locator('.row[data-key="apiKey"] .dim').innerText(), 'Key saved');
    await emit(page, { provider: 'openrouter', model: 'openai/gpt-5' }, {});
    assert.equal(await page.locator('.row[data-key="apiKey"] input').count(), 1);
    assert.deepEqual(errors, []);
  });

  await t.test('settings: server address and model errors in plain words, server text as plain text', async () => {
    const { page, errors, shot } = await open('settings', 'en', { provider: 'ollama', model: 'llama3.2', baseUrl: '' }, {}, '.row[data-key="baseUrl"]');
    // Ollama takes no key: no key row. The address field holds the catalog address.
    assert.equal(await page.locator('.row[data-key="apiKey"]').count(), 0);
    const url = page.locator('.row[data-key="baseUrl"] input');
    assert.equal(await url.inputValue(), 'http://127.0.0.1:11434/v1');
    await url.fill('http://192.168.1.20:11434/v1');
    await url.press('Enter');
    assert.deepEqual((await sets(page)).at(-1), { cmd: 'set', key: 'baseUrl', value: 'http://192.168.1.20:11434/v1' });
    // The server is down: the plain sentence, and Refresh asks again.
    await page.evaluate(() => { replies.models = { models: [], error: 'connect ECONNREFUSED 127.0.0.1:11434' }; });
    await page.locator('.row[data-key="model"] button', { hasText: 'Refresh' }).click();
    await page.waitForSelector('.row[data-key="model"] .bad');
    assert.equal(await page.locator('.row[data-key="model"] .bad').innerText(),
      'Ollama does not answer. Make sure that the server runs and the address is correct, then click Refresh.');
    await shot('offline-en');
    await page.evaluate(() => { replies.models = { error: 'HTTP 401 Unauthorized' }; });
    await page.locator('.row[data-key="model"] button', { hasText: 'Refresh' }).click();
    await page.waitForFunction(() => document.querySelector('.row[data-key="model"] .bad')?.textContent.includes('accept'));
    assert.equal(await page.locator('.row[data-key="model"] .bad').innerText(), 'Ollama does not accept the key. Check the key or save a new one.');
    // Unknown server text goes in as text: no element comes from it.
    await page.evaluate(() => { replies.models = { error: '<img src=x onerror="window.hacked=1">Bad gateway' }; });
    await page.locator('.row[data-key="model"] button', { hasText: 'Refresh' }).click();
    await page.waitForFunction(() => document.querySelector('.row[data-key="model"] .bad')?.textContent.includes('gateway'));
    assert.equal(await page.locator('.row[data-key="model"] .bad').innerText(), '<img src=x onerror="window.hacked=1">Bad gateway');
    assert.equal(await page.locator('.rows img').count(), 0);
    assert.equal(await page.evaluate(() => window.hacked), undefined);
    // Bad entries of a list are dropped; an empty list asks for a name.
    await page.evaluate(() => { replies.models = { models: [{ id: 'ok-1' }, { id: 'no spaces' }, { id: 5 }, null] }; });
    await page.locator('.row[data-key="model"] button', { hasText: 'Refresh' }).click();
    await page.waitForSelector('.row[data-key="model"] .dd');
    await page.locator('.row[data-key="model"] .dd').click();
    assert.deepEqual(await page.locator('.ddlist li').allInnerTexts(), ['ok-1']);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { replies.models = { models: [] }; });
    await page.locator('.row[data-key="model"] button', { hasText: 'Refresh' }).click();
    await page.waitForFunction(() => document.querySelector('.row[data-key="model"] [role=status]')?.textContent.includes('no models'));
    // The catalog address again sets the default (empty).
    await emit(page, { provider: 'ollama', model: 'llama3.2', baseUrl: 'http://192.168.1.20:11434/v1' });
    await page.locator('.row[data-key="baseUrl"] input').fill('http://127.0.0.1:11434/v1');
    await page.locator('.row[data-key="baseUrl"] input').press('Enter');
    assert.deepEqual((await sets(page)).at(-1), { cmd: 'set', key: 'baseUrl', value: '' });
    // A subscription provider shows no address; Custom shows an empty one with an example.
    await emit(page, { provider: 'custom', model: 'any', baseUrl: '' });
    assert.equal(await page.locator('.row[data-key="baseUrl"] input').inputValue(), '');
    assert.equal(await page.locator('.row[data-key="baseUrl"] input').getAttribute('placeholder'), 'http://127.0.0.1:8080/v1');
    assert.deepEqual(errors, []);
  });

  await t.test('settings in Greek and Arabic: translated picker, Arabic right to left', async () => {
    for (const lang of ['el', 'ar']) {
      const { page, errors, shot } = await open('settings', lang, { provider: 'groq', model: 'llama-3.3-70b' }, { groq: true }, '.row[data-key="apiKey"]');
      const s = read(lang);
      assert.equal(await page.evaluate(() => document.documentElement.dir), lang === 'ar' ? 'rtl' : 'ltr');
      assert.equal(await page.locator('.row[data-key="apiKey"] .dim').innerText(), s['provider.keySaved']);
      assert.equal(await page.locator('.row[data-key="apiKey"] a').innerText(), s['provider.getKey']);
      assert.equal(await page.locator('.row[data-key="model"] .name small').innerText(), s['provider.modelHelp']);
      await page.locator('.row[data-key="provider"] .dd').click();
      const heads = await page.locator('.ddlist li.ddgroup').evaluateAll((l) => l.map((x) => x.textContent));
      assert.deepEqual(heads, ['subscription', 'cloud', 'local', 'other'].map((g) => s[`provider.group.${g}`]));
      await shot(`picker-${lang}`);
      await page.keyboard.press('Escape');
      await page.evaluate(() => { replies.models = { error: 'This model cannot use tools.' }; });
      await page.locator('.row[data-key="model"] button', { hasText: s['provider.refresh'] }).click();
      await page.waitForSelector('.row[data-key="model"] .bad');
      assert.equal(await page.locator('.row[data-key="model"] .bad').innerText(), s['provider.err.noTools']);
      await shot(`settings-${lang}`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });

  await t.test('first run: a compat provider skips the agent download and shows its fields', async () => {
    for (const lang of ['en', 'el', 'ar']) {
      const { page, errors, shot } = await open('firstrun', lang, { provider: 'claude' }, {}, '.step .dd');
      const s = { ...read('en'), ...read(lang) };
      const dd = page.locator('.step .dd');
      await dd.focus();
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('End');
      assert.equal(await page.locator('.ddlist li.at').innerText(), 'Custom (OpenAI-compatible)');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      assert.deepEqual(await sets(page), [{ cmd: 'set', key: 'provider', value: 'ollama' }]);
      await emit(page, { provider: 'ollama', model: 'llama3.2' });
      await page.waitForSelector('.step .row[data-key="baseUrl"]');
      assert.equal(await page.locator('.step p').innerText(), s['first.chooseProvider']);
      assert.equal(await page.locator('.step .row[data-key="apiKey"]').count(), 0);
      await page.waitForSelector('.step .row[data-key="model"] .dd');
      assert.deepEqual((await calls(page, 'ensureAgent')).filter((c) => c[1] === 'ollama'), [], 'no agent download for ollama');
      await shot(`first-ollama-${lang}`);
      // A cloud provider with a key: the password field and the key page.
      await page.locator('.step .dd').first().click();
      await page.locator('.ddlist li', { hasText: 'Mistral AI' }).click();
      await page.waitForSelector('.step .row[data-key="apiKey"] input[type=password]');
      await page.locator('.step .row[data-key="apiKey"] a').click();
      assert.deepEqual((await calls(page, 'openKeyPage')).at(-1), ['openKeyPage', 'mistral']);
      await page.locator('.step .row[data-key="apiKey"] input').fill(KEY);
      await page.locator('.step .row[data-key="apiKey"] button').click();
      await page.waitForSelector('.step .row[data-key="apiKey"] .dim');
      assert.ok(!(await page.content()).includes(KEY), 'the key is not in the DOM');
      // Next goes on to the speech models.
      await page.locator('.step .bar .primary').click();
      await page.waitForFunction(() => document.querySelectorAll('.steps .done').length === 2);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
});
