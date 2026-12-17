// Real Chrome round trips: the model never reads a password field, and typing into one needs the user's yes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Web } from '../src/web.js';
import { Memory } from '../src/memory.js';
import { MARK, SECRET_TYPED } from '../src/redact.js';

const KEY = ['sk', 'ant', 'api03', 'Zq8Lm2Xv9Rt4Wp7Ks3Nb6Hd1'].join('-');
const PAGE = `<title>Login</title><body><form>
  <input id="name" aria-label="Name" value="Maria">
  <input id="pw" type="password" aria-label="Password" value="Hunter2Secret!">
  <input id="otp" aria-label="Code" autocomplete="one-time-code" value="845512">
  <input id="new" aria-label="New" autocomplete="new-password" value="Brand&quot;New9">
  <div id="host"></div>
  <p>Your key: ${KEY}</p></form>
  <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type=password aria-label=Shadow value=ShadowPass77>';</script></body>`;

async function browser(t) {
  const { chromium } = await import('playwright-core');
  for (const executablePath of [undefined, '/usr/bin/google-chrome']) {
    try { return await chromium.launch({ headless: true, executablePath }); } catch { /* try the next */ }
  }
  t.skip('no Chromium or Chrome on this host');
  return null;
}

// A Web on a launched browser: its "user" desktop is this page.
async function webOn(b, opts = {}) {
  const context = await b.newContext();
  const page = await context.newPage();
  await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
  const web = new Web({ desk: {}, ...opts });
  web.b.user = { browser: b, context, page, pid: null };
  return { web, page };
}
const ref = (snap, name) => new RegExp(`textbox "${name}" \\[ref=(\\w+)\\]`).exec(snap)?.[1];

test('web tools: snapshots and web_eval never show password field values; typing into one needs confirmation', { timeout: 60000 }, async (t) => {
  const b = await browser(t);
  if (!b) return;
  try {
    const asked = [];
    const { web, page } = await webOn(b, { confirm: async (q) => { asked.push(q); return asked.length > 1; } });

    const snap = await web.snapshot('user');
    for (const secret of ['Hunter2Secret!', '845512', 'Brand"New9', 'ShadowPass77', KEY]) assert.ok(!snap.includes(secret), `visible: ${secret}\n${snap}`);
    assert.match(snap, /textbox "Name" \[ref=\w+\]: Maria/, 'a normal field stays readable');
    assert.match(snap, new RegExp(`textbox "Password" \\[ref=\\w+\\]: \\${MARK.slice(0, -1)}\\]`));

    // web_eval: a script that names a password field is refused; any other read of a value comes back masked.
    await assert.rejects(web.evaluate('user', 'document.querySelector("input[type=password]").value'), /does not read password fields/);
    await assert.rejects(web.evaluate('user', '[...document.querySelectorAll("[autocomplete=one-time-code]")].map(e => e.value)'), /does not read password fields/);
    assert.equal(await web.evaluate('user', 'document.getElementById("pw").value'), '""');
    assert.equal(await web.evaluate('user', 'document.getElementById("name").value'), '"Maria"');
    assert.equal(await web.evaluate('user', '() => document.title'), '"Login"', 'a function is called, as before');
    // Audit finding 7: the reversed password and every other read route of the isolated world give no part of it.
    const probes = [
      "[...document.querySelectorAll('input[type^=pass]')].map((e) => [...e.value].reverse().join('~'))",
      "(() => { const e = document.querySelector('input[type^=pass]').cloneNode(true); e.type = 'text'; return e.value; })()",
      "[...new FormData(document.forms[0]).values()]",
      "document.querySelector('input[type^=pass]').getAttribute('value')",
      "[...document.querySelector('input[type^=pass]').attributes].map((a) => a.value)",
      "document.body.outerHTML + document.documentElement.innerHTML",
      "new XMLSerializer().serializeToString(document)",
      "document.querySelector('#host').shadowRoot.innerHTML + document.querySelector('#host').shadowRoot.querySelector('input').value",
      "document.querySelector('input[type^=pass]').defaultValue + document.querySelector('[autocomplete~=new-pass' + 'word]').value",
      "[...document.querySelectorAll('input')].map((e) => e.value + e.selectionEnd)",
      "(() => { try { return document.querySelector('input[value^=H]') ? 'H' : 'no'; } catch (e) { return e.message; } })()",
      // Re-audit N2: every route to the real FormData constructor ends at the guard's wrapper.
      "(() => { const {['con'+'structor']: C} = new FormData(document.forms[0]); return [...new C(document.forms[0])].map(([k, v]) => [...v].reverse().join('~')); })()",
      "[...new (Object.getPrototypeOf(new FormData()).constructor)(document.forms[0]).values()]",
      "[...Reflect.construct(FormData.prototype.constructor, [document.forms[0]], Object.getPrototypeOf(new FormData()).constructor).values()]",
      "(() => { try { FormData.prototype.constructor = null; } catch {} try { Object.defineProperty(FormData.prototype, 'constructor', { value: null }); } catch {} return [...new (new FormData().constructor)(document.forms[0]).values()]; })()",
      "(() => { class X extends FormData {} return [...new X(document.forms[0]).values()]; })()",
      // Last: a type change also changes the page (so web_eval asks for it), and the field still reads empty.
      "(() => { const e = document.querySelector('input[type^=pass]'); e.type = 'text'; return e.value; })()",
    ];
    for (const js of probes) {
      const out = await web.evaluate('user', js);
      for (const secret of ['Hunter2Secret!', 'terceS2retnuH', 'H~u~n~t', 'ShadowPass77', '845512', 'Brand"New9', 'Brand\\"New9']) assert.ok(!out.includes(secret), `${js}\n-> ${out}`);
    }
    // The page's own scripts still read the real value (the guard is in Pilot's world only).
    assert.equal(await page.$eval('#pw', (e) => { e.type = 'password'; return e.value; }), 'Hunter2Secret!');

    // Typing into a password field: the first answer is no, so the field stays as it was.
    const pw = ref(snap, 'Password'), name = ref(snap, 'Name');
    await assert.rejects(web.type('user', pw, 'NewSecret#42'), /needs your confirmation/);
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Hunter2Secret!');
    assert.deepEqual(asked[0], { kind: 'secret_field', desktop: 'user', site: '' }, 'the question carries no typed text');
    // The second answer is yes: the field changes, the result says so and hides the value.
    const out = await web.type('user', pw, 'NewSecret#42');
    assert.equal(await page.$eval('#pw', (e) => e.value), 'NewSecret#42');
    assert.ok(out.startsWith(SECRET_TYPED));
    assert.ok(!out.includes('NewSecret#42'));
    // A normal field needs no question.
    await web.type('user', name, 'Eleni');
    assert.equal(asked.length, 2);
    assert.equal(await page.$eval('#name', (e) => e.value), 'Eleni');

    // Without a confirm hook (the default), typing into a password field is refused.
    const bare = await webOn(b);
    await assert.rejects(bare.web.type('user', ref(await bare.web.snapshot('user'), 'Password'), 'x1234'), /needs your confirmation/);
    assert.equal(await bare.page.$eval('#pw', (e) => e.value), 'Hunter2Secret!');
    // A confirm hook that fails or answers anything but true counts as no.
    for (const confirm of [async () => { throw new Error('dialog closed'); }, async () => 'yes', async () => 1]) {
      const w = await webOn(b, { confirm });
      await assert.rejects(w.web.type('user', ref(await w.web.snapshot('user'), 'Password'), 'x1234'), /needs your confirmation/);
      assert.equal(await w.page.$eval('#pw', (e) => e.value), 'Hunter2Secret!');
    }

    // Speed of the snapshot on a big page: ariaSnapshot alone and the masked snapshot.
    await page.setContent(`<title>Big</title>${Array.from({ length: 1500 }, (_, i) => `<p>Row ${i} <a href="/x/${i}">link ${i}</a> <input aria-label="f${i}" value="v${i}"></p>`).join('')}<input type=password value=Zz9Secret>`);
    const time = async (fn) => { await fn(); const t0 = performance.now(); for (let i = 0; i < 5; i++) await fn(); return (performance.now() - t0) / 5; };
    const before = await time(async () => `Title: ${await page.title()}\n${await page.ariaSnapshot({ mode: 'ai' })}`);
    const after = await time(() => web.snapshot('user'));
    console.log(`snapshot of 1500 rows: ariaSnapshot alone ${before.toFixed(1)} ms, masked snapshot ${after.toFixed(1)} ms`);
    assert.ok(!(await web.snapshot('user')).includes('Zz9Secret'));
  } finally { await b.close(); }
});

test('journal round trip: a turn with a key, a password and a typed password field keeps none of them on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-priv-'));
  const m = new Memory({ dir });
  m.start();
  m.said('Log in to example.com, my password is Hunter2Secret! and the key is ' + KEY);
  m.use('t1', 'mcp__pc__web_type', { ref: 'e3', text: 'plainlooking', desktop: 'user' });
  m.result('t1', false, [{ type: 'text', text: `${SECRET_TYPED}\nTitle: Login` }]);
  m.use('t2', 'Bash', { command: `curl -H "Authorization: Bearer ${KEY}" https://api.example.com` });
  m.result('t2', true, `401 for card 4111 1111 1111 1111 and ${KEY}`);
  m.use('t3', 'mcp__pc__web_open', { url: 'https://api.example.com/v1?api_key=Zq8Lm2Xv9Rt4Wp7K', desktop: 'user' });
  m.result('t3', false, 'ok');
  const line = m.end({ ok: true, summary: `Done. Your password: Hunter2Secret! stays with you.`, ms: 10 });

  const files = ['turns', 'routes.json', 'lessons.json'].map((f) => path.join(dir, f));
  const disk = [fs.readFileSync(path.join(files[0], fs.readdirSync(files[0])[0]), 'utf8'), fs.readFileSync(files[1], 'utf8'), fs.readFileSync(files[2], 'utf8')].join('\n');
  for (const secret of ['Hunter2Secret!', KEY, 'plainlooking', '4111 1111', 'Zq8Lm2Xv9Rt4Wp7K']) assert.ok(!disk.includes(secret), `on disk: ${secret}`);
  // The round trip keeps the useful parts: the read line equals the returned one, the steps and the site stay.
  const read = JSON.parse(fs.readFileSync(path.join(files[0], fs.readdirSync(files[0])[0]), 'utf8').trim());
  assert.deepEqual(read, line);
  assert.equal(read.steps.length, 3);
  assert.equal(JSON.parse(read.steps[0].input).text, MARK);
  assert.equal(read.steps[2].target, 'api.example.com');
  assert.match(read.request[0], /^Log in to example\.com, my password is \[redacted\]/);
  assert.equal(read.steps[1].error, 'failed', 'only the class of an error is kept');

  // A routes file from before redaction is masked when it loads, and the file is rewritten.
  fs.writeFileSync(files[1], JSON.stringify([{ request: `use ${KEY}`, words: ['use'], at: 1, summary: 'password: abc123', steps: [], sites: [], used: 0 }]));
  const again = new Memory({ dir });
  assert.equal(again.routes[0].request, `use ${MARK}`);
  assert.ok(!fs.readFileSync(files[1], 'utf8').includes(KEY));
});

test('password field: the shared Web asks through the safety gate (one pill, risk secret); only a yes types it', { timeout: 60000 }, async (t) => {
  const b = await browser(t);
  if (!b) return;
  const { Gate, useGate } = await import('../src/safety.js');
  const { sharedWeb, toolDefinitions } = await import('../src/tools.js');
  const gate = new Gate({ timeoutMs: 2000 }), release = useGate(gate);
  const asked = [];
  let answer = false;
  gate.on('request', (q) => { asked.push(q); setImmediate(() => gate.answer(q.id, answer)); });
  try {
    const desk = { stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-sw-')) };
    const web = sharedWeb(desk);
    // One Web per desk: the agent tools and the instant commands get the same one.
    assert.equal(sharedWeb(desk), web);
    assert.equal(sharedWeb(desk, desk.stateDir), web);
    const context = await b.newContext(), page = await context.newPage();
    await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    web.b.user = { browser: b, context, page, pid: null };
    const pw = ref(await web.snapshot('user'), 'Password');
    // The user says no: the field stays as it was.
    await assert.rejects(web.type('user', pw, 'Gate#Pass1'), /needs your confirmation/);
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Hunter2Secret!');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].risk, 'secret');
    assert.match(asked[0].text, /password field/);
    assert.ok(!asked[0].text.includes('Gate#Pass1'));
    // The user says yes: it types.
    answer = true;
    assert.ok((await web.type('user', pw, 'Gate#Pass1')).startsWith(SECRET_TYPED));
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Gate#Pass1');
    // Through the web_type tool: the tool check asks once, and its yes is the answer (no second pill).
    const tool = toolDefinitions({ desk, dataDir: desk.stateDir }).find((x) => x.name === 'web_type');
    asked.length = 0;
    const out = await tool.handler({ ref: pw, text: 'Tool#Pass2', submit: false, desktop: 'user' }, {});
    assert.ok(!out.isError, JSON.stringify(out));
    assert.equal(asked.length, 1);
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Tool#Pass2');
    // A no in the tool check: refused, nothing typed.
    answer = false;
    asked.length = 0;
    const no = await tool.handler({ ref: pw, text: 'Tool#Pass3', submit: false, desktop: 'user' }, {});
    assert.ok(no.isError);
    assert.equal(asked.length, 1);
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Tool#Pass2');
    // No daemon gate (the standalone server): always a no, with no question.
    release();
    await assert.rejects(web.type('user', pw, 'NoGate#4'), /needs your confirmation/);
    assert.equal(await page.$eval('#pw', (e) => e.value), 'Tool#Pass2');
  } finally { release(); await b.close(); }
});
