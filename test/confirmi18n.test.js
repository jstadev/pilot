// The confirm question in the UI language: the key and params of each question (src/safety.js), the shell library
// (shell/ConfirmEvent.js) and the app pill (app/ui/confirm.js, rendered in Chromium) on the real language files, and
// the deny rule for Pilot's Windows control pipe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Gate, checkCommand, classify, confirmSecret, useGate } from '../src/safety.js';
import { LANGUAGES } from '../app/ui/i18n.js';

const I18N = path.resolve('app/ui/i18n');
const read = (code) => JSON.parse(fs.readFileSync(path.join(I18N, `${code}.json`), 'utf8'));
const src = fs.readFileSync(new URL('../shell/ConfirmEvent.js', import.meta.url), 'utf8');
assert.match(src, /^\.pragma library\n/);
const lib = vm.runInNewContext(src.replace(/^\.pragma library\n/, '') + '\n;({ pick, strings, parse, question, label })', {});
const ID = 'ab'.repeat(16);

// ---- Keys and params from the rules ----

test('each question carries a key of the language files and plain params; the English text stays', async () => {
  const en = read('en');
  const cases = [
    [classify('Bash', { command: 'rm -rf dist' }, { cwd: '/home/user/proj' }), 'deleteFiles', { detail: 'rm -rf dist' }],
    [classify('Bash', { command: 'make build' }, { cwd: '/home/user/proj' }), 'shell', { detail: 'make build' }],
    [classify('mcp__pc__web_click', { ref: 'e1' }, { host: 'shop.example', target: { tag: 'button', name: 'Pay now' } }), 'clickName', { button: 'Pay now', host: 'shop.example' }],
    [classify('mcp__pc__web_click', { ref: 'e1' }, {}), 'clickRef', { ref: 'e1' }],
    [classify('mcp__pc__key', { combo: 'ctrl+w', desktop: 'user' }, { app: 'firefox' }), 'closeWindow', { where: 'user' }],
    [classify('mcp__pc__key', { combo: 'Return' }, { app: 'slack' }), 'pressKeyIn', { key: 'Return', app: 'slack' }],
    [classify('mcp__pc__click', { x: 5, y: 6, desktop: 'user' }, {}), 'clickAt', { x: '5', y: '6', where: 'user' }],
    [classify('mcp__pc__element_act', { action: 'press', id: 3, desktop: 'user' }, { target: { tag: 'button', name: 'Delete' } }), 'pressName', { button: 'Delete', where: 'user', place: 'window' }],
    [classify('mcp__pc__web_open', { url: 'https://evil.example/?k=1' }, {}), 'open', { host: 'evil.example' }],
    [classify('Write', { file_path: '/etc/hosts' }, { cwd: '/home/user/proj' }), 'writeOutside', { file: '/etc/hosts' }],
  ];
  for (const [verdict, key, params] of cases) {
    assert.equal(verdict.ask.key, key, verdict.ask.text);
    assert.deepEqual(verdict.ask.params, params, key);
    assert.match(verdict.ask.text, /^The agent wants to /);
    assert.ok(Object.hasOwn(en, `confirm.q.${key}`), key);
  }
  // The password field question of web.js goes through the gate with its key; the text never holds the typed text.
  const gate = new Gate({ timeoutMs: 50 });
  const off = useGate(gate);
  const seen = [];
  gate.on('request', (r) => seen.push(r));
  assert.equal(await confirmSecret({ desktop: 'user', site: 'bank.example' }), false);
  off();
  assert.equal(seen[0].key, 'typePasswordField');
  assert.deepEqual(seen[0].params, { host: 'bank.example', where: 'user' });
});

test('every language file has every confirm string with the slots of the English one', () => {
  const en = read('en');
  const keys = Object.keys(en).filter((k) => /^confirm\.(?:q|why)\.|^confirm\.(?:onScreen|thePage|theWindow)$/.test(k));
  assert.equal(keys.length, 52);
  const slots = (t) => (t.match(/\{\w+\}/g) ?? []).sort().join();
  for (const code of LANGUAGES) {
    const raw = fs.readFileSync(path.join(I18N, `${code}.json`), 'utf8');
    // One line per file, en.json indented.
    assert.equal(raw.split('\n').length, code === 'en' ? Object.keys(en).length + 3 : 2, code);
    const s = read(code);
    for (const k of keys) {
      assert.ok(typeof s[k] === 'string' && s[k].trim(), `${code} ${k}`);
      assert.equal(slots(s[k]), slots(en[k]), `${code} ${k}`);
      if (code !== 'en' && !/^confirm\.(?:theWindow|thePage)$/.test(k)) assert.notEqual(s[k], en[k], `${code} ${k} is translated`);
    }
  }
});

// ---- The shell library ----

test('shell: a Greek and an Arabic confirm show the translated question; an unknown key shows the English text', () => {
  const en = lib.strings(fs.readFileSync(path.join(I18N, 'en.json'), 'utf8'));
  const tr = (code) => lib.strings(fs.readFileSync(path.join(I18N, `${code}.json`), 'utf8'));
  const ev = { ev: 'confirm', id: ID, risk: 'secret', key: 'typePasswordField', params: { host: 'bank.example', where: 'user' },
    text: 'The agent wants to type into a password field on bank.example on your screen. It enters or sends a password or a key. The text is not shown.' };
  const q = lib.parse(ev);
  assert.equal(lib.question(q, 'el', tr('el'), en, true), 'Πληκτρολόγηση σε πεδίο κωδικού στο bank.example στην οθόνη σας;');
  assert.equal(lib.question(q, 'el', tr('el'), en, false), 'Πληκτρολόγηση σε πεδίο κωδικού στο bank.example στην οθόνη σας; Εισάγει ή στέλνει κωδικό ή κλειδί.');
  assert.equal(lib.question(q, 'ar', tr('ar'), en, true), 'الكتابة في حقل كلمة مرور في bank.example على شاشتك؟');
  assert.equal(lib.label(tr('ar'), en, 'confirm.allow', 'Allow'), read('ar')['confirm.allow']);
  // English UI, an unknown key, a bad param: the English text of the event.
  assert.equal(lib.question(q, 'en', en, en, false), null);
  assert.equal(lib.question(lib.parse({ ...ev, key: 'noSuchQuestion' }), 'el', tr('el'), en, false), null);
  assert.equal(lib.parse({ ...ev, key: '../x' }).key, null);
  assert.equal(lib.parse({ ...ev, params: { host: 'x', evil: 'y' } }).params, null);
  assert.equal(lib.parse({ ...ev, params: { host: 5 } }).params, null);
  assert.equal(lib.parse({ ...ev, params: { host: 'x'.repeat(201) } }).params, null);
  // A param is text: slots in it stay as written, nothing expands twice.
  assert.equal(lib.question(lib.parse({ ...ev, params: { host: '{where}<b>' } }), 'el', tr('el'), en, true), 'Πληκτρολόγηση σε πεδίο κωδικού στο {where}<b>;');
  // Bad events are dropped.
  for (const bad of [null, 'x', { ...ev, id: 'x' }, { ...ev, risk: 'nuke' }, { ...ev, text: 'x'.repeat(401) }, { ...ev, ev: 'confirmed' }]) assert.equal(lib.parse(bad), null);
  // The language: the setting, else the OS language, else English. A bad file gives no strings.
  assert.equal(lib.pick('el', ['de-DE']), 'el');
  assert.equal(lib.pick('auto', ['ar-EG', 'en']), 'ar');
  assert.equal(lib.pick('xx', ['xx']), 'en');
  assert.equal(lib.pick('auto', 'zh_TW'), 'zh');
  assert.deepEqual(JSON.parse(JSON.stringify(lib.strings('{"a":1,"b":"ok"}'))), { b: 'ok' });
  assert.deepEqual(JSON.parse(JSON.stringify(lib.strings('not json'))), {});
});

// ---- The app pill, rendered ----

const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

test('app: Greek and Arabic pills render the translated question, an unknown key the English one', { skip: !exe && 'no Chromium in ~/.cache/ms-playwright' }, async (t) => {
  const { chromium } = await import('playwright-core');
  const UI = path.resolve('app/ui');
  const server = http.createServer((req, res) => {
    const file = path.join(UI, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: exe });
  t.after(() => browser.close());
  const en = read('en');
  // window.pilot of preload.cjs with the hello of app/main.js: the strings of the language over English.
  const open = async (lang, view) => {
    const page = await browser.newPage({ viewport: { width: 420, height: 300 } });
    await page.addInitScript(([strings, lang]) => {
      window.sent = []; window.listeners = [];
      window.pilot = { send: (m) => window.sent.push(m), onEvent: (fn) => window.listeners.push(fn), mic() {},
        call: async (name) => (name === 'hello' ? { state: null, settings: null, replay: [],
          i18n: { setting: lang, lang, dir: lang === 'ar' ? 'rtl' : 'ltr', strings } } : null) };
      window.emit = (ev) => window.listeners.forEach((fn) => fn(ev));
    }, [{ ...en, ...read(lang) }, lang]);
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?view=${view}`);
    await page.waitForFunction(() => window.listeners.length > 0 && document.documentElement.lang);
    return page;
  };
  const ev = { ev: 'confirm', id: ID, risk: 'send', key: 'clickName', params: { button: 'Send', host: 'mail.example.com' },
    text: 'The agent wants to click "Send" on mail.example.com. It can send a message or a form.' };

  const el = await open('el', 'pill');
  await el.evaluate((ev) => window.emit(ev), ev);
  assert.equal(await el.locator('.confirm-text').innerText(), 'Κλικ στο «Send» στο mail.example.com;');
  assert.equal(await el.locator('.confirm-deny').innerText(), read('el')['confirm.deny']);
  assert.equal(await el.locator('.confirm').getAttribute('aria-label'), 'Κλικ στο «Send» στο mail.example.com; Μπορεί να στείλει μήνυμα ή φόρμα.');

  const ar = await open('ar', 'panel');
  await ar.evaluate((ev) => window.emit(ev), { ...ev, params: { button: '<img src=x onerror=alert(1)>', host: 'mail.example.com' } });
  assert.equal(await ar.locator('.confirm-text').innerText(), 'النقر على «<img src=x onerror=alert(1)>» في mail.example.com؟ قد يرسل رسالة أو نموذجًا.');
  assert.equal(await ar.locator('.confirm img').count(), 0, 'a param is text, never HTML');
  assert.equal(await ar.evaluate(() => document.documentElement.dir), 'rtl');

  // An unknown key and a bad param: the English text of the event.
  await el.evaluate((ev) => window.emit({ ...ev, key: 'noSuchQuestion' }), ev);
  assert.equal(await el.locator('.confirm-text').innerText(), 'Click "Send" on mail.example.com?');
  await el.evaluate((ev) => window.emit({ ...ev, params: { button: ['x'] } }), ev);
  assert.equal(await el.locator('.confirm-text').innerText(), 'Click "Send" on mail.example.com?');
  // English UI: the English sentence as before.
  const eng = await open('en', 'panel');
  await eng.evaluate((ev) => window.emit(ev), ev);
  assert.equal(await eng.locator('.confirm-text').innerText(), ev.text);
});

// ---- Deny: Pilot's Windows control pipe ----

test('the agent shell cannot reach the Windows control pipe in any quoting', () => {
  const denied = [
    String.raw`[System.IO.File]::OpenWrite('\\.\pipe\pilot-petro')`,
    String.raw`node -e "require('net').connect('\\\\.\\pipe\\pilot-petro')"`,
    String.raw`echo {"cmd":"x"} > \\.\pipe\pilot-petro`,
    String.raw`python -c "open(r'//./pipe/pilot-petro','w')"`,
    String.raw`$p = '\\.\pipe\' + 'pil' + 'ot-petro'`,
    String.raw`$p = "\\.\pi${'`'}pe\pil${'`'}ot-petro"`,
    String.raw`echo x > \\.\pi^pe\pil^ot-petro`,
    String.raw`$c = New-Object System.IO.Pipes.NamedPipeClientStream('.', 'pilot-petro'); $c.Connect()`,
    String.raw`$c = [System.IO.Pipes.NamedPipeClientStream]::new(".", "PILOT-" + $env:USERNAME)`,
    String.raw`$n = 'pilot-x'; $c = New-Object IO.Pipes.NamedPipeClientStream '.', $n`,
    String.raw`Get-ChildItem \\.\pipe\ | Where-Object Name -like 'pilot*'`,
  ];
  for (const c of denied) {
    assert.equal(checkCommand(c), 'It talks to the Pilot control socket.', c);
    assert.ok(classify('Bash', { command: c }, { cwd: '/home/user/proj' }).deny, c);
  }
  for (const c of ['Get-ChildItem C:\\Users\\petro\\Documents', 'echo pilot', 'systemctl --user status pipewire', '[System.IO.Pipes.NamedPipeClientStream]::new(".", "other-app")']) {
    assert.notEqual(checkCommand(c), 'It talks to the Pilot control socket.', c);
  }
});
