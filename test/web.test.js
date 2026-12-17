// Headless tests for src/web.js (no Chrome): coordinate mapping, URL and file checks, snapshot cut, and the web tools
// reached through the MCP server with a fake Web.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cut, toScreen, checkUrl, fileUrl, consentSweep, Web, SNAP_MAX } from '../src/web.js';
import { createTools } from '../src/tools.js';

test('toScreen: element centre to screen pixels', () => {
  // Measured on a test machine: window 950x1030 at 960,40, Chrome reports outer 1049x1137, inner 1049x1050 (dpr 0.906).
  // The red button box 849.4,60 80x50 was seen by grim at screen 1730..1790, 173..218.
  const p = toScreen({ x: 849.38, y: 60, width: 80, height: 50 }, { x: 960, y: 40, w: 950, h: 1030 }, { outerW: 1049, outerH: 1137, innerW: 1049, innerH: 1050 });
  assert.deepEqual(p, { x: 1765, y: 196 });
  // Side borders: 8 px each, toolbar 80 px, scale 1.
  assert.deepEqual(toScreen({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, w: 816, h: 696 }, { outerW: 816, outerH: 696, innerW: 800, innerH: 608 }), { x: 13, y: 85 });
});

test('toScreen: the point stays inside the window', () => {
  const win = { x: 100, y: 50, w: 400, h: 300 };
  const m = { outerW: 400, outerH: 300, innerW: 400, innerH: 260 };
  assert.deepEqual(toScreen({ x: 5000, y: 5000, width: 10, height: 10 }, win, m), { x: 499, y: 349 });
  assert.deepEqual(toScreen({ x: -900, y: -900, width: 10, height: 10 }, win, m), { x: 100, y: 50 });
});

test('checkUrl: only http and https', () => {
  assert.equal(checkUrl('https://example.com'), 'https://example.com/');
  assert.equal(checkUrl('http://localhost:3000/a?b=1'), 'http://localhost:3000/a?b=1');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'example.com', '']) {
    assert.throws(() => checkUrl(bad), /URL/, bad);
  }
});

test('fileUrl: existing html, pdf, image or txt below home or /tmp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-web-'));
  try {
    const ok = path.join(dir, 'a b.html');
    fs.writeFileSync(ok, '<p>x</p>');
    assert.equal(fileUrl(ok, '/nonexistent-home'), `file://${fs.realpathSync(dir)}/a%20b.html`);
    fs.writeFileSync(path.join(dir, 'k.pem'), 'x');
    assert.throws(() => fileUrl(path.join(dir, 'k.pem')), /html, pdf, image/);
    assert.throws(() => fileUrl(path.join(dir, 'none.html')), /No such file/);
    assert.throws(() => fileUrl('relative.html'), /absolute/);
    fs.mkdirSync(path.join(dir, 'd.html'));
    assert.throws(() => fileUrl(path.join(dir, 'd.html')), /Not a file/);
    // A link from /tmp to a file outside home and /tmp is refused (the real path counts).
    fs.symlinkSync('/etc/hostname', path.join(dir, 'h.txt'));
    if (fs.existsSync('/etc/hostname')) assert.throws(() => fileUrl(path.join(dir, 'h.txt'), '/nonexistent-home'), /home folder or \/tmp/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => fileUrl('/etc/passwd', '/nonexistent-home'), /home folder or \/tmp/);
});

test('cut: long snapshots end with (cut)', () => {
  assert.equal(cut('abc'), 'abc');
  const long = cut('x'.repeat(SNAP_MAX + 500));
  assert.equal(long.length, SNAP_MAX);
  assert.ok(long.endsWith('\n(cut)'));
  assert.equal(cut('x'.repeat(SNAP_MAX)).length, SNAP_MAX);
});

test('tools: web tools reach Web with "user" as the default desktop', async () => {
  const calls = [], actions = [];
  const web = {
    open: async (d, url, o) => { calls.push(['open', d, url, o]); return `Title: T\nURL: ${url}\n\n- link "x" [ref=e2]`; },
    click: async (d, ref) => { calls.push(['click', d, ref]); return 'after'; },
    evaluate: async (d, js) => { calls.push(['eval', d, js]); return '"v"'; },
    // The safety check reads the element first (src/safety.js): here a plain link.
    page: async () => ({ url: () => 'https://example.com/' }),
    locator: () => ({ evaluate: async () => ({ tag: 'a', name: 'x', editable: false }) }),
  };
  const t = createTools({ desk: {}, web, onAction: (a) => actions.push(a) }).instance._registeredTools;
  const call = async (name, args) => {
    const parsed = await t[name].inputSchema.parseAsync(args);
    return t[name].handler(parsed, {});
  };
  assert.match((await call('web_open', { url: 'https://example.com' })).content[0].text, /ref=e2/);
  assert.equal((await call('web_click', { ref: 'e2', desktop: 'own' })).content[0].text, 'after');
  assert.equal((await call('web_eval', { js: 'location.host' })).content[0].text, '"v"');
  assert.deepEqual(calls, [['open', 'user', 'https://example.com/', { newTab: false }], ['click', 'own', 'e2'], ['eval', 'user', 'location.host']]);
  assert.deepEqual(actions.map((a) => [a.tool, a.desktop]), [['web_open', 'user'], ['web_click', 'own'], ['web_eval', 'user']]);

  const bad = await call('web_open', { url: 'file:///etc/passwd' });
  assert.equal(bad.isError, true);
  const both = await call('show', { url: 'https://a.com', file: '/tmp/x.html' });
  assert.match(both.content[0].text, /either a url or a file/);
  const shown = await call('show', { url: 'https://example.com' });
  assert.equal(shown.content[0].text, 'Title: T\nURL: https://example.com/');
  assert.equal(actions.at(-1).desktop, 'user');
  await assert.rejects(t.web_type.inputSchema.parseAsync({ ref: 'e1', text: 'x'.repeat(4001) }));
  await assert.rejects(t.web_eval.inputSchema.parseAsync({ js: 'x'.repeat(8001) }));
  await assert.rejects(t.web_press.inputSchema.parseAsync({ key: 'a;rm' }));
});

// A real headless Chromium on a headless host (Playwright's build, else Chrome), when one is installed: banners in the main frame, in an
// iframe and in a shadow root, a late banner, and buttons outside a banner that must stay untouched.
test('consent banners: refused first, accepted last; in frames and shadow roots, late ones too; other buttons untouched', { timeout: 60000 }, async (t) => {
  const { chromium } = await import('playwright-core');
  let browser;
  for (const executablePath of [undefined, '/usr/bin/google-chrome']) {
    try { browser = await chromium.launch({ headless: true, executablePath }); break; } catch { /* try the next */ }
  }
  if (!browser) return t.skip('no Chromium or Chrome on this host');
  try {
    const context = await browser.newContext();
    await context.addInitScript(consentSweep, true);
    const web = new Web({ desk: {} });
    const page = await context.newPage();
    const html = (body) => `data:text/html;charset=utf-8,${encodeURIComponent(`<title>T</title><body>${body}<script>window.hits=[];document.addEventListener('click',e=>hits.push(e.target.id),true)</script></body>`)}`;
    const clicks = () => page.evaluate(() => window.hits);

    // A refuse button wins over accept and settings.
    await page.goto(html('<button id="other">OK</button><div id="qc-cmp2-ui"><button id="more">ΠΕΡΙΣΣΟΤΕΡΕΣ ΕΠΙΛΟΓΕΣ</button><button id="no">ΔΙΑΦΩΝΩ</button><button id="yes">ΣΥΜΦΩΝΩ</button></div>'));
    assert.equal(await web.consent(page), 'rejected');
    assert.deepEqual(await clicks(), ['no']);
    assert.equal(await web.consent(page), false, 'reported once');

    // No refuse button: open the settings, then refuse there, else save the defaults (optional cookies stay off).
    const layer = (inner) => html(`<div class="cookie-banner"><button id="set" onclick="this.parentNode.insertAdjacentHTML('beforeend','${inner}')">Manage options</button><button id="yes">Accept all</button></div>`);
    await page.goto(layer('<div><button id=rej>Reject all</button><button id=sv>Save</button></div>'));
    assert.equal(await web.consent(page), 'rejected');
    assert.deepEqual(await clicks(), ['set', 'rej']);
    await page.goto(layer('<div><button id=sv>Αποθήκευση επιλογών</button></div>'));
    assert.equal(await web.consent(page), 'rejected');
    assert.deepEqual(await clicks(), ['set', 'sv']);

    // Settings show no refuse or save: accept after the wait.
    await page.goto(html('<button id="other">OK</button><div id="didomi-host"><p>Cookies</p><button id="set">Ρυθμίσεις</button><button id="yes"> ΣΥΜΦΩΝΩ </button></div>'));
    assert.equal(await web.consent(page), 'accepted');
    assert.deepEqual(await clicks(), ['set', 'yes']);

    // Pay or consent: "Reject all and subscribe" costs money and is never clicked.
    await page.goto(html('<div id="consent-wall"><button id="yes">Accept all</button><button id="pay">Reject all and subscribe</button></div>'));
    assert.equal(await web.consent(page), 'accepted');
    assert.deepEqual(await clicks(), ['yes']);

    // Pay or consent with settings: the settings lead to the paywall, so accept at once.
    await page.goto(html('<div id="consent-wall"><button id="yes">Consent and continue</button><button id="sub">Subscribe now</button><button id="pref">Preferences</button></div>'));
    assert.equal(await web.consent(page), 'accepted');
    assert.deepEqual(await clicks(), ['yes']);

    // The site's script binds the button 1 s late: the first click does nothing, a repeat click closes the banner.
    await page.goto(html('<div class="cookie-banner"><button id="no">Reject all</button></div><script>setTimeout(()=>{no.onclick=()=>no.parentNode.remove()},1000)</script>'));
    assert.equal(await web.consent(page), 'rejected');
    await page.waitForFunction(() => !document.getElementById('no'), null, { timeout: 4000 });
    assert.ok((await clicks()).length >= 2, 'clicked again');

    // A footer "Cookie settings" button with no banner stays untouched.
    await page.goto(html('<div class="cookie-footer"><button id="cs">Cookie settings</button></div>'));
    assert.equal(await web.consent(page, { wait: true }), false);
    assert.deepEqual(await clicks(), []);

    await page.goto(html('<div role="dialog"><p>We use cookies.</p><a id="acc" href="#">Accept all cookies</a></div><div class="footer"><button id="f">Accept</button></div>'));
    assert.equal(await web.consent(page), 'accepted');
    assert.deepEqual(await clicks(), ['acc']);

    // No banner: nothing clicked, and the check stays fast.
    await page.goto(html('<button id="ok">OK</button><div class="modal"><button id="agree">Agree</button></div>'));
    const t0 = Date.now();
    assert.equal(await web.consent(page), false);
    assert.ok(Date.now() - t0 < 1500);
    assert.deepEqual(await clicks(), []);

    // A banner in an iframe and one in a shadow root.
    const inner = '<div class="qc-cmp2-container"><button id="in" onclick="parent.postMessage(\'in\',\'*\')">Αποδοχή όλων</button></div>';
    await page.goto(html(`<iframe srcdoc="${inner.replace(/"/g, '&quot;')}"></iframe><script>window.msgs=[];addEventListener('message',e=>msgs.push(e.data))</script>`));
    await page.frames()[1].waitForSelector('#in');
    assert.equal(await web.consent(page), 'accepted');
    assert.deepEqual(await page.evaluate(() => window.msgs), ['in']);
    await page.goto(html('<div id="usercentrics-root"></div><script>const r=document.getElementById("usercentrics-root").attachShadow({mode:"open"});r.innerHTML="<div><button>Accept All</button></div>";r.querySelector("button").onclick=()=>hits.push("shadow")</script>'));
    assert.equal(await web.consent(page), 'accepted');
    // One click: the document listener sees the shadow host (event retargeting), the button handler sees the button.
    assert.deepEqual(await clicks(), ['usercentrics-root', 'shadow']);

    // A banner that shows 400 ms after load: the init script answers it, the next check reports it.
    await page.goto(html('<script>setTimeout(()=>{document.body.insertAdjacentHTML("beforeend","<div id=\\"onetrust-banner-sdk\\"><button id=\\"late\\">I agree</button></div>")},400)</script>'));
    await page.waitForFunction(() => window.hits.includes('late'), null, { timeout: 3000 });
    assert.equal(await web.consent(page), 'accepted');
    await page.goto(html('<script>setTimeout(()=>{document.body.insertAdjacentHTML("beforeend","<div id=\\"onetrust-banner-sdk\\"><button id=\\"lno\\">Reject All</button><button id=\\"lok\\">I agree</button></div>")},400)</script>'));
    await page.waitForFunction(() => window.hits.length > 0, null, { timeout: 3000 });
    assert.equal(await web.consent(page), 'rejected');
    assert.deepEqual(await clicks(), ['lno']);
  } finally {
    await browser.close();
  }
});

test('Web takes the browser profiles and CDP ports of its desk, so an app or dev instance never uses the live ones', () => {
  const own = new Web({ desk: { stateDir: '/tmp/dev-state', ports: { user: 9541, own: 9542 } } });
  assert.deepEqual([own.profiles, own.ports], [{ user: '/tmp/dev-state/chrome-user', own: '/tmp/dev-state/chrome' }, { user: 9541, own: 9542 }]);
  const live = new Web({ desk: {}, home: '/home/user' });
  assert.deepEqual([live.profiles.user, live.ports], ['/home/user/.local/state/pilot/chrome-user', { user: 9341, own: 9342 }]);
});

// Real headless Chrome: the click label names the element the safety check read in the page, never the ref (bug 5).
test('web_click: the action label shows the element name from the page, never the internal ref', { timeout: 60000 }, async (t) => {
  const { chromium } = await import('playwright-core');
  let browser;
  for (const executablePath of [undefined, '/usr/bin/google-chrome']) {
    try { browser = await chromium.launch({ headless: true, executablePath }); break; } catch { /* try the next */ }
  }
  if (!browser) return t.skip('no Chromium or Chrome on this host');
  try {
    const page = await browser.newPage();
    await page.setContent('<a id="e1" href="#x">Read the  full\n story</a><span id="e2"></span><button id="e3">' + 'Long '.repeat(20) + '</button>');
    const web = new Web({ desk: {} });
    web.page = async () => page;
    web.locator = (p, ref) => p.locator(`#${ref}`);
    web.click = async () => 'Clicked.';
    const actions = [];
    const tools = createTools({ desk: {}, web, onAction: (a) => actions.push(a) }).instance._registeredTools;
    const click = (ref) => tools.web_click.handler(tools.web_click.inputSchema.parse({ ref, desktop: 'user' }), {});
    await click('e1');
    assert.equal(actions.at(-1).label, 'Click "Read the full story" in Chrome on your screen');
    await click('e2');
    assert.equal(actions.at(-1).label, 'Click an element in Chrome on your screen');
    await click('e3');
    assert.match(actions.at(-1).label, /^Click "(Long ){7}Long…" in Chrome/);
    for (const a of actions) assert.doesNotMatch(a.label, /\be\d\b/);
  } finally {
    await browser.close();
  }
});
