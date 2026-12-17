// Web: two browsers (Chrome, Edge or Chromium) that the agent drives through CDP (Playwright), so pages are read as DOM
// text, not screenshots. "user" = a browser window on the user's screen, so the user sees what the agent does. "own" = the agent's
// own browser: on its sway desktop on Linux, headless on Windows and macOS (they have no second desktop).
// Clicks and typing go through CDP: the user's OS cursor never moves. Before each action on "user" the overlay agent cursor
// glides to the element centre in screen pixels.
import { spawn as spawnProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redact, SECRET_TYPED } from './redact.js';

export const SNAP_MAX = 12000;
const GLIDE_MS = 180, ACT_MS = 10000, NAV_MS = 20000, CONSENT_MS = 1500, CONSENT_OPEN_MS = 2500, CONSENT_QUIET_MS = 700, CHECK_MS = 8000;
const SHOW_EXT = new Set(['.html', '.htm', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.txt']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The longest a web_eval waits for the page: its own guard, the script (CDP stops a sync script at 10 s) and a promise
// it returns, which CDP waits for with no limit.
export const EVAL_MS = 15000;
// A page that never answers (a busy main thread, a promise that never settles) must not hold the turn: p or an error.
export function timed(p, ms, what = 'The page did not answer.') {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
}

// The first installed Chrome, Edge or Chromium of this OS. env: process.env (Windows folders); exists: a file test.
// Linux: the real binaries first. /usr/bin/google-chrome-stable and /usr/bin/chromium are scripts that add the
// user's own flags (~/.config/chrome-flags.conf, e.g. --load-extension); they are the last choice.
export function findBrowser({ os = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  let list;
  if (os === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    list = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'Chromium\\Application\\chrome.exe']
      .flatMap((f) => roots.map((r) => path.win32.join(r, f)));
  } else if (os === 'darwin') {
    list = ['Google Chrome', 'Microsoft Edge', 'Chromium'].flatMap((a) => [`/Applications/${a}.app/Contents/MacOS/${a}`,
      ...(env.HOME ? [`${env.HOME}/Applications/${a}.app/Contents/MacOS/${a}`] : [])]);
  } else {
    list = ['/opt/google/chrome/chrome', '/opt/microsoft/msedge/msedge', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser',
      ...['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge-stable'].map((b) => `/usr/bin/${b}`)];
  }
  const hit = list.find((f) => exists(f));
  if (!hit) throw new Error('No Chrome, Edge or Chromium is installed. Install one of them, then try again.');
  return hit;
}

// Browser arguments. Linux runs Wayland windows on both desktops; elsewhere "own" is headless. No extension runs in
// a Pilot browser: an extension of the user (a flags file, a sync) could read or change the pages the agent works on.
export function browserArgs({ os = process.platform, desktop, profile, port }) {
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-features=Translate']; // no translate bubble over the user's page
  if (os === 'linux') args.push('--ozone-platform=wayland');
  else if (desktop === 'own') args.push('--headless=new');
  return [...args, '--new-window', 'about:blank'];
}

// Cut text to max chars and say so.
export function cut(text, max = SNAP_MAX) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max - 6)}\n(cut)`;
}

// Runs inside a page or a frame (Playwright sends its source: no outer names). Answers a cookie or consent banner with
// the least consent it allows: 1. a refuse button (Reject all, Necessary only); 2. else its settings, then refuse or
// save the defaults there (optional cookies stay off); 3. else, when 1.5 s after that nothing refuses, accept. Labels
// match whole, so "Reject all and subscribe" (pay or consent) is never clicked. The banner is an element whose id,
// class or aria-label names consent, a dialog that mentions cookies, or a whole frame from a consent URL.
// watch = init script mode: keep looking while the DOM changes for 20 s, for banners that come after the page loaded.
// Returns "rejected" or "accepted" (now or since the last call), "opened" while its settings open, else false.
export function consentSweep(watch) {
  const BOX = /cookie|consent|gdpr|cmp|didomi|onetrust|cookiebot|qc-cmp|usercentrics|privacy/i;
  const NO = new Set(['reject', 'reject all', 'decline', 'decline all', 'deny', 'deny all', 'refuse', 'refuse all',
    'disagree', 'i disagree', 'do not agree', 'i do not agree', 'do not accept', 'i do not accept', 'do not consent',
    "don't consent", 'no thanks', 'no, thanks', 'necessary only', 'only necessary', 'strictly necessary only',
    'essential only', 'only essential', 'accept necessary', 'accept only necessary', 'accept essential',
    'accept only essential', 'allow necessary', 'allow necessary only', 'allow only necessary', 'allow essential',
    'use necessary only', 'use necessary cookies only', 'use essential cookies only', 'necessary cookies only',
    'essential cookies only', 'reject optional', 'reject non-essential', 'reject additional', 'continue without accepting',
    'continue without agreeing', 'continue without consent', 'continue without consenting',
    'διαφωνω', 'δεν συμφωνω', 'δεν συγκατατιθεμαι', 'δεν αποδεχομαι', 'απορριψη', 'απορριψη ολων', 'απορριπτω',
    'αρνηση', 'αρνηση ολων', 'αρνουμαι', 'μονο τα απαραιτητα', 'μονο απαραιτητα', 'μονο τα αναγκαια', 'μονο αναγκαια',
    'μονο τα απολυτως απαραιτητα', 'αποδοχη απαραιτητων', 'αποδοχη μονο απαραιτητων', 'αποδοχη μονο των απαραιτητων',
    'συνεχεια χωρις αποδοχη', 'συνεχεια χωρις συναινεση', 'συνεχεια χωρις συγκαταθεση',
    'ablehnen', 'alle ablehnen', 'nur notwendige', 'nur erforderliche', 'refuser', 'tout refuser',
    'continuer sans accepter', 'rechazar', 'rechazar todo', 'rifiuta', 'rifiuta tutto', 'weigeren', 'alles weigeren']);
  const MORE = new Set(['manage options', 'manage settings', 'manage preferences', 'manage choices', 'manage cookies',
    'cookie settings', 'cookie preferences', 'settings', 'preferences', 'options', 'more options', 'customize',
    'customise', 'διαχειριση επιλογων', 'διαχειριση ρυθμισεων', 'διαχειριση', 'ρυθμισεις', 'περισσοτερες επιλογες',
    'επιλογες', 'προτιμησεις', 'προσαρμογη', 'einstellungen', 'parametres', 'configuracion', 'impostazioni']);
  const SAVE = new Set(['save', 'save choices', 'save my choices', 'save settings', 'save preferences', 'save and exit',
    'save & exit', 'confirm choices', 'confirm my choices', 'confirm selection', 'allow selection', 'accept selected',
    'accept selection', 'αποθηκευση', 'αποθηκευση ρυθμισεων', 'αποθηκευση επιλογων', 'αποθηκευση προτιμησεων',
    'αποθηκευση και εξοδος', 'επιβεβαιωση επιλογων', 'αποδοχη επιλεγμενων', 'αποδοχη επιλογων']);
  const OK = new Set(['accept', 'accept all', 'allow all', 'agree', 'i agree', 'yes, i agree', 'ok', 'got it', 'consent',
    'accept and continue', 'agree and continue', 'consent and continue', 'accept and close', 'agree and close', 'συμφωνω', 'αποδοχη', 'αποδοχη ολων', 'αποδεχομαι', 'ενταξει',
    'συνεχεια', 'συναινεση', 'αποδοχη και συνεχεια', 'akzeptieren', 'alle akzeptieren', 'accepter', 'tout accepter', 'accepter et continuer',
    'aceptar', 'aceptar todo', 'accetta', 'accetta tutto', 'zustimmen', 'zustimmen und weiter', 'akzeptieren und weiter']);
  // Pay or consent: refusing means a subscription. Its settings lead to the paywall, so such a banner is accepted.
  const PAY = /subscri|abonn|\babo\b|συνδρομ|bezahl|\bpay\b/;
  const SETTLE = 1500; // time for a settings layer to show before the accept fallback
  const norm = (t) => String(t || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/(?: των)? (?:cookies|μπισκοτων|μπισκοτα)$/, '');
  const named = (e) => BOX.test(`${e.id || ''} ${e.getAttribute('class') || ''} ${e.getAttribute('aria-label') || ''}`);
  const dialog = (e) => (e.tagName === 'DIALOG' || /^(?:alert)?dialog$/.test(e.getAttribute('role') || '')) && /cookie|μπισκοτ/i.test(norm(e.textContent));
  const inBanner = (b) => {
    if (window !== window.top && BOX.test(location.href)) return true;
    for (let e = b, i = 0; e && i < 30; e = e.parentElement || e.getRootNode().host, i++) if (named(e) || dialog(e)) return true;
    return false;
  };
  const shown = (b) => b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden';
  // A settings link to another page would leave the page the user looks at.
  const leaves = (b) => b.tagName === 'A' && !/^(?:#|javascript:|$)/i.test(b.getAttribute('href') || '');
  // The init script and a later check share this window: a button is clicked once.
  const done = (window.__pilotConsentDone ??= new WeakSet());
  const buttons = () => {
    const roots = [document], out = [];
    for (let i = 0; i < roots.length; i++) for (const e of roots[i].querySelectorAll('*')) if (e.shadowRoot) roots.push(e.shadowRoot);
    for (const r of roots) {
      for (const b of r.querySelectorAll('button, [role=button], a, input[type=button], input[type=submit]')) {
        if (!done.has(b)) out.push([norm(b.tagName === 'INPUT' ? b.value : b.innerText || b.textContent || b.getAttribute('aria-label')), b]);
      }
    }
    return out;
  };
  const sweep = () => {
    if (!document.documentElement) return false;
    // One answer per document. A click before the site's script is ready does nothing: while the same button still
    // shows, click it again, at most 3 times, 800 ms apart. Report the answer once.
    const ans = window.__pilotConsentAnswered;
    if (ans) {
      if (ans.n < 3 && Date.now() - ans.at > 800 && ans.b.isConnected && shown(ans.b)) { ans.at = Date.now(); ans.n++; ans.b.click(); }
      return false;
    }
    const list = buttons();
    const find = (test, ok = () => true) => list.find(([l, b]) => test(l) && ok(b) && shown(b) && inBanner(b))?.[1];
    const has = (set) => (l) => set.has(l);
    const click = (b, kind) => {
      done.add(b);
      if (kind !== 'opened') window.__pilotConsentAnswered = { b, at: Date.now(), n: 1 };
      b.click();
      return kind;
    };
    const opened = window.__pilotConsentOpened ?? 0;
    let b;
    if ((b = find(has(NO)))) return click(b, 'rejected');
    if (opened && (b = find(has(SAVE)))) return click(b, 'rejected');
    // Settings only of a banner that asks (an accept button shows): a "Cookie settings" footer link alone is no banner.
    if (!opened && find(has(OK)) && !find((l) => PAY.test(l)) && (b = find(has(MORE), (x) => !leaves(x)))) {
      window.__pilotConsentOpened = Date.now();
      return click(b, 'opened');
    }
    if (opened && Date.now() - opened < SETTLE) return 'opened';
    if ((b = find(has(OK)))) return click(b, 'accepted');
    return false;
  };
  if (!watch) {
    const before = window.__pilotConsent || false;
    window.__pilotConsent = false;
    const now = sweep();
    return now === 'rejected' || now === 'accepted' ? now : before || now;
  }
  const start = () => {
    let timer = null;
    const mo = new MutationObserver(() => { timer ??= setTimeout(check, 150); });
    const check = () => {
      timer = null;
      const r = sweep();
      if (r === 'opened') timer = setTimeout(check, 300); // until the settings layer shows or SETTLE ends
      else if (r) {
        window.__pilotConsent = r;
        mo.disconnect();
        for (const ms of [900, 1800, 2700]) setTimeout(sweep, ms); // the repeat clicks, when the banner stays
      }
    };
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    setTimeout(() => mo.disconnect(), 20000);
    check();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  return false;
}

// Runs in a page or a frame (Playwright sends its source): the values of its password fields, shadow roots too. Pilot
// reads them only to mask them in what the model gets (ariaSnapshot shows the value of every text box).
export function secretFieldValues() {
  const out = [], roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const e of roots[i].querySelectorAll('*')) {
      if (e.shadowRoot) roots.push(e.shadowRoot);
      if (e.tagName === 'INPUT' && e.value && (e.type === 'password'
        || /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i.test(e.getAttribute('autocomplete') || ''))) out.push(e.value);
    }
  }
  return out;
}

// A web_eval script that names passwords at all is refused: no script reads a password field by any selector.
const SECRET_JS = /passw(?:or)?d|one-time-code/i;

// web_eval runs in an isolated world (its own JavaScript globals over the same DOM). This guard runs there first, in
// every frame: password, one-time-code and card fields read as empty through every getter that shows their text, also
// after a type change or a clone, and frames give no window of their own. The page's own scripts are not touched.
export const EVAL_WORLD = 'pilot-eval';
export const EVAL_GUARD = `(() => {
  if (globalThis.__pilotGuard) return;
  const d = Object.getOwnPropertyDescriptor, P = HTMLInputElement.prototype, typeOf = d(P, 'type').get, attr = Element.prototype.getAttribute;
  const AUTO = /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\\s|$)/i;
  const marked = new WeakSet();
  const secret = (e) => e instanceof HTMLInputElement && (marked.has(e) || typeOf.call(e) === 'password' || AUTO.test(attr.call(e, 'autocomplete') || ''));
  const inputs = (root) => { const out = [], roots = [root]; for (let i = 0; i < roots.length; i++) for (const e of roots[i].querySelectorAll('*')) { if (e.shadowRoot) roots.push(e.shadowRoot); if (e instanceof HTMLInputElement) out.push(e); } return out; };
  for (const e of inputs(document)) if (secret(e)) marked.add(e);
  const hide = (proto, key, empty) => { const o = d(proto, key); if (o?.get) Object.defineProperty(proto, key, { ...o, get() { return secret(this) ? empty : o.get.call(this); } }); };
  for (const [k, v] of [['value', ''], ['valueAsNumber', NaN], ['valueAsDate', null], ['selectionStart', 0], ['selectionEnd', 0], ['validationMessage', ''], ['textLength', 0]]) hide(P, k, v);
  hide(P, 'validity', { valid: true, valueMissing: false, tooShort: false, tooLong: false, patternMismatch: false, typeMismatch: false });
  for (const m of ['checkValidity', 'reportValidity']) { const f = P[m]; P[m] = function () { return secret(this) ? true : f.call(this); }; }
  for (const [C, keys] of [[HTMLIFrameElement, ['contentWindow', 'contentDocument']], [HTMLFrameElement, ['contentWindow', 'contentDocument']], [HTMLObjectElement, ['contentWindow', 'contentDocument']]]) for (const k of keys) { const o = d(C.prototype, k); if (o) Object.defineProperty(C.prototype, k, { ...o, get: () => null }); }
  // Every way to the real FormData constructor (the global, prototype.constructor, getPrototypeOf(fd).constructor,
  // Reflect.construct with any new.target) ends at the wrapper, and the wrapper and the prototype are frozen.
  const FD = FormData, construct = Reflect.construct;
  const Safe = function FormData(form, submitter) { const f = construct(FD, arguments.length > 1 ? [form, submitter] : form === undefined ? [] : [form]); for (const e of form?.elements ?? []) if (secret(e) && e.name) f.set(e.name, ''); return f; };
  Object.defineProperty(FD.prototype, 'constructor', { value: Safe, writable: false, configurable: false, enumerable: false });
  Object.defineProperty(Safe, 'prototype', { value: FD.prototype, writable: false, configurable: false, enumerable: false });
  Object.freeze(Safe); Object.freeze(FD.prototype);
  Object.defineProperty(globalThis, 'FormData', { value: Safe, writable: false, configurable: false, enumerable: false });
  Reflect.construct = function (target, args, newTarget) { return construct(target === FD ? Safe : target, args, ...(arguments.length > 2 ? [newTarget === FD ? Safe : newTarget] : [])); };
  Object.freeze(Reflect);
  const toText = Selection.prototype.toString;
  Selection.prototype.toString = function () { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return secret(a) ? '' : toText.call(this); };
  const keep = (proto, m) => { const f = proto[m]; proto[m] = function (...args) { const out = f.apply(this, args), from = this instanceof Node ? this : args[0]; if (from instanceof Node && out instanceof Node) { const a = from instanceof Element || from instanceof DocumentFragment ? [from, ...inputs(from)] : [], b = out instanceof Element || out instanceof DocumentFragment ? [out, ...inputs(out)] : []; a.forEach((e, i) => { if (secret(e) && b[i]) marked.add(b[i]); }); } return out; }; };
  keep(Node.prototype, 'cloneNode'); keep(Document.prototype, 'importNode');
  // The value attribute (a default value, or a value that a framework copies there) is hidden the same way.
  const isValue = (n) => String(n).toLowerCase() === 'value';
  hide(P, 'defaultValue', '');
  for (const m of ['getAttribute', 'getAttributeNS']) { const f = Element.prototype[m]; Element.prototype[m] = function (...a) { return secret(this) && isValue(a.at(-1)) ? (f.apply(this, a) === null ? null : '') : f.apply(this, a); }; }
  for (const m of ['getAttributeNode', 'getAttributeNodeNS']) { const f = Element.prototype[m]; Element.prototype[m] = function (...a) { return secret(this) && isValue(a.at(-1)) ? null : f.apply(this, a); }; }
  for (const k of ['value', 'nodeValue', 'textContent']) { const o = d(k === 'value' ? Attr.prototype : Node.prototype, k); if (o?.get) Object.defineProperty(k === 'value' ? Attr.prototype : Node.prototype, k, { ...o, get() { return this instanceof Attr && secret(this.ownerElement) && isValue(this.name) ? '' : o.get.call(this); } }); }
  // A copy without the value attribute of secret fields. A shadow root cannot be cloned: its children go in a div.
  const strip = (root) => {
    const clone = (n) => Node.prototype.cloneNode.call(n, true);
    let c;
    if (root instanceof ShadowRoot) { c = document.createElement('div'); for (const ch of root.childNodes) c.append(clone(ch)); } else c = clone(root);
    const a = [root, ...inputs(root)], b = [c, ...inputs(c)];
    a.forEach((e, i) => { if (secret(e) && b[i] instanceof Element) b[i].removeAttribute('value'); });
    return c;
  };
  const inner = d(Element.prototype, 'innerHTML').get;
  for (const [C, k] of [[Element, 'outerHTML'], [Element, 'innerHTML'], [ShadowRoot, 'innerHTML']]) { const o = d(C.prototype, k); if (o?.get) Object.defineProperty(C.prototype, k, { ...o, get() { if (!inputs(this).concat(this instanceof HTMLInputElement ? [this] : []).some(secret)) return o.get.call(this); return this instanceof ShadowRoot ? inner.call(strip(this)) : o.get.call(strip(this)); } }); }
  const ser = XMLSerializer.prototype.serializeToString;
  XMLSerializer.prototype.serializeToString = function (n) { return ser.call(this, n instanceof Element || n instanceof Document || n instanceof DocumentFragment ? (inputs(n).concat(n instanceof HTMLInputElement ? [n] : []).some(secret) ? strip(n instanceof Document ? n.documentElement : n) : n) : n); };
  // A selector or an XPath on the value attribute tests a password letter by letter.
  const noValue = (q) => { if (/value/i.test(String(q))) throw new Error('Pilot: a selector on the value attribute is not allowed.'); };
  for (const C of [Element, Document, DocumentFragment]) for (const m of ['querySelector', 'querySelectorAll', 'matches', 'closest', 'webkitMatchesSelector']) { const f = C.prototype[m]; if (f) C.prototype[m] = function (q, ...a) { noValue(q); return f.call(this, q, ...a); }; }
  const xp = Document.prototype.evaluate;
  Document.prototype.evaluate = function (q, ...a) { noValue(q); return xp.call(this, q, ...a); };
  Object.defineProperty(globalThis, '__pilotGuard', { value: true });
})()`;

// A web_eval script in the isolated world of the main frame, after the guard in every frame. A script that is a function
// is called, as Playwright's page.evaluate does. -> the value as JSON data.
export async function evalIsolated(page, js, { ms = EVAL_MS } = {}) {
  const cdp = await page.context().newCDPSession(page);
  try {
    return await timed(evalIn(cdp, js), ms, `The script did not finish within ${ms / 1000} s.`);
  } finally { await cdp.detach().catch(() => {}); }
}
async function evalIn(cdp, js) {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const ids = [], walk = (t) => { ids.push(t.frame.id); for (const c of t.childFrames ?? []) walk(c); };
  walk(frameTree);
  const worlds = await Promise.all(ids.map((frameId) => cdp.send('Page.createIsolatedWorld', { frameId, worldName: EVAL_WORLD })
    .then((w) => w.executionContextId, () => null)));
  await Promise.all(worlds.filter((id) => id !== null).map((contextId) => cdp.send('Runtime.evaluate', { expression: EVAL_GUARD, contextId })));
  if (worlds[0] === null) throw new Error('The page is not ready for a script. Try again.');
  const thrown = (r) => { if (r.exceptionDetails) throw new Error(`The script failed: ${String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0].slice(0, 300)}`); return r.result; };
  const first = thrown(await cdp.send('Runtime.evaluate', { expression: js, contextId: worlds[0], awaitPromise: true, timeout: 10000 }));
  if (!first.objectId) return first.unserializableValue !== undefined ? null : first.value;
  const out = thrown(await cdp.send('Runtime.callFunctionOn', { objectId: first.objectId, awaitPromise: true, returnByValue: true,
    functionDeclaration: first.type === 'function' ? 'function () { return this(); }' : 'function () { return this; }' }));
  return out.value;
}

// Element box (viewport CSS px) -> screen point. win = the window rect on the screen; m = outer/inner sizes of the
// browser window. Side borders are equal, the toolbar is on top. The point stays inside the window.
export function toScreen(box, win, m) {
  const s = m.outerW > 0 ? win.w / m.outerW : 1;
  const side = Math.max(0, (m.outerW - m.innerW) / 2);
  const top = Math.max(0, m.outerH - m.innerH - side);
  const x = win.x + (side + box.x + box.width / 2) * s;
  const y = win.y + (top + box.y + box.height / 2) * s;
  const clamp = (v, lo, n) => Math.round(Math.min(Math.max(v, lo), lo + n - 1));
  return { x: clamp(x, win.x, win.w), y: clamp(y, win.y, win.h) };
}

// A URL Claude may open: http or https only.
export function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`Not a valid URL: ${redact(String(url)).slice(0, 100)}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https URLs can be opened.');
  return u.href;
}

// A local file the user can see: an existing html, pdf, image or text file below $HOME or /tmp. Returns a file:// URL.
export function fileUrl(file, home = os.homedir()) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Give the absolute path of the file.');
  let real;
  try { real = fs.realpathSync(file); } catch { throw new Error(`No such file: ${file}`); }
  const under = (dir) => {
    let d;
    try { d = fs.realpathSync(dir); } catch { d = path.resolve(dir); }
    return real.startsWith(`${d.replace(/\/+$/, '')}/`);
  };
  if (!under(home) && !under('/tmp')) throw new Error('Only files below your home folder or /tmp can be shown.');
  if (!fs.statSync(real).isFile()) throw new Error(`Not a file: ${file}`);
  if (!SHOW_EXT.has(path.extname(real).toLowerCase())) throw new Error('Only html, pdf, image and txt files can be shown.');
  return pathToFileURL(real).href;
}

// The owner uids of the sockets that listen on 127.0.0.1:port, from the text of /proc/net/tcp.
export function listenerUids(text, port) {
  const want = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return String(text).split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f[1] === want && f[3] === '0A').map((f) => Number(f[7]));
}

// The reason a browser start failed, from the result of Web.launch.
export function startError(d, exe, r) {
  const who = d === 'own' ? 'Your own browser' : 'The browser on the user screen', name = path.basename(exe);
  if (r.error) return `${who} did not start: ${name} ${r.error === 'ENOENT' ? 'is not installed' : `cannot run (${r.error})`}.`;
  if (r.timeout) return `${who} did not open its debug port within 10 s.`;
  if (r.code === 0) return `${who} did not open its debug port: a browser with that profile runs already. Close it and try again.`;
  return `${who} did not start: ${name} ended with ${r.signal ? `signal ${r.signal}` : `exit code ${r.code}`}.`;
}

export class Web {
  // dataDir: the app data folder for the browser profiles, and ports: the CDP ports; both default to those of the desk
  // (its instance), else the Linux daemon's. browser: a browser path (default: findBrowser).
  // confirm({ kind: 'secret_field', desktop, site }): resolves true when the user allows typing into a password field
  // (default: the desk's confirm, else no).
  constructor({ desk, home = os.homedir(), dataDir = desk?.stateDir ?? path.join(home, '.local/state/pilot'), ports = desk?.ports ?? { user: 9341, own: 9342 },
    os: system = process.platform, browser, confirm, spawn = spawnProcess } = {}) {
    this.desk = desk;
    this.spawn = spawn;
    this.confirm = confirm ?? ((q) => desk?.confirm?.(q) ?? false);
    this.home = home;
    this.os = system;
    this.browser = browser;
    this.profiles = { user: path.join(dataDir, 'chrome-user'), own: path.join(dataDir, 'chrome') };
    this.ports = ports;
    this.b = {};          // desktop -> { browser, context, page, pid }
    this.starting = {};   // desktop -> Promise while connecting
    this.hosts = new Set(); // hosts already opened: their consent cookie is set, so no wait for a late banner
  }

  // The user's session display: Hyprland exports it to the systemd user session (like type.js); desk.env is the fallback.
  async userEnv() {
    const env = this.desk.env('user');
    try {
      const out = String(await this.desk.exec('systemctl', ['--user', 'show-environment'], { timeout: 5000 }));
      const m = /^WAYLAND_DISPLAY=(wayland-\d+)$/m.exec(out);
      if (m) env.WAYLAND_DISPLAY = m[1];
    } catch { /* keep desk.env */ }
    return env;
  }

  // Start a program detached. Resolves { up: true } when the port opens, { code, signal } or { error } when the
  // program ends first, else { timeout: true } after 10 s.
  async launch(cmd, argv, env, port) {
    let end = null;
    const child = this.spawn(cmd, argv, { ...(env && { env }), detached: true, stdio: 'ignore' });
    child.on('error', (e) => { end ??= { error: e.code ?? e.message }; });
    child.on('exit', (code, signal) => { end ??= { code, signal }; });
    child.unref();
    for (let i = 0; i < 50; i++) {
      if (await this.alive(port)) return { up: true };
      if (end) return end;
      await sleep(200);
    }
    return (await this.alive(port)) ? { up: true } : end ?? { timeout: true };
  }

  async alive(port) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      return r.ok;
    } catch { return false; }
  }

  // The browser endpoint, checked before Pilot connects: another local user's program on the port must not get
  // Pilot's clicks and typing. DevToolsActivePort in the profile (a 0700 folder; Chrome writes it for some starts) holds
  // the port and the random browser path, which another program cannot know. Without that file, on Linux the listener
  // must belong to this user (/proc/net/tcp). Chrome writes the file just after it opens the port, so it gets 2 s.
  async endpoint(d, port) {
    const file = path.join(this.profiles[d], 'DevToolsActivePort');
    const version = async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
        const u = r.ok ? (await r.json())?.webSocketDebuggerUrl : null;
        return typeof u === 'string' && new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[\\w-]{1,64}$`).test(u) ? u : null;
      } catch { return null; }
    };
    const refuse = () => new Error(`The program on port ${port} is not the browser Pilot started, so Pilot did not connect. Close the program that uses port ${port}, then try again.`);
    for (let i = 0; i < 20; i++) {
      if (i) await sleep(100);
      let text = null;
      try { text = await fs.promises.readFile(file, 'utf8'); } catch { /* no file for this start */ }
      const [p, wsPath] = (text ?? '').split('\n');
      if (text !== null && Number(p) === port) {
        if ((await version()) === `ws://127.0.0.1:${port}${wsPath}`) return `ws://127.0.0.1:${port}${wsPath}`;
        continue;
      }
      if (this.os !== 'linux') { const u = await version(); if (u) return u; continue; }
      let tcp = '';
      try { tcp = await fs.promises.readFile('/proc/net/tcp', 'utf8'); } catch { /* no procfs: no owner to check */ }
      const uids = listenerUids(tcp, port);
      if (!uids.length || uids.some((u) => u !== process.getuid())) throw refuse();
      const u = await version();
      if (u) return u;
    }
    throw refuse();
  }

  // Connect to the browser of a desktop; start Chrome first when its port is closed.
  async get(d) {
    if (d !== 'user' && d !== 'own') throw new Error(`Unknown desktop: ${d}`);
    if (this.b[d]?.browser.isConnected()) return this.b[d];
    this.starting[d] ??= this.connect(d).finally(() => { delete this.starting[d]; });
    return this.starting[d];
  }

  async connect(d) {
    const port = this.ports[d];
    let fresh = false, userWin = null, home = null;
    if (!(await this.alive(port))) {
      const linux = this.os === 'linux';
      // A new window takes the user's focus: remember the user's window and pointer to give them back after the start.
      if (d === 'user') [userWin, home] = await Promise.all([this.desk.active(), this.desk.userPos().catch(() => null)]);
      if (d === 'own' && linux) this.desk.check('own');
      const exe = this.browser ?? findBrowser({ os: this.os });
      fs.mkdirSync(this.profiles[d], { recursive: true, mode: 0o700 });
      const args = browserArgs({ os: this.os, desktop: d, profile: this.profiles[d], port });
      let r;
      if (linux) {
        const env = d === 'user' ? await this.userEnv() : this.desk.env('own');
        // Its own systemd scope: a restart of pilot.service must not close the browser the user is looking at.
        r = await this.launch('systemd-run', ['--user', '--scope', '--quiet', `--unit=pilot-chrome-${d}-${Date.now()}`, '--', exe, ...args], env, port);
        // No systemd user manager here (no systemd, another runtime dir): start the browser directly.
        if (!r.up && !r.timeout) r = await this.launch(exe, args, env, port);
      } else {
        // Detached: the browser the user looks at outlives a restart of Pilot.
        r = await this.launch(exe, args, undefined, port);
      }
      if (!r.up) throw new Error(startError(d, exe, r));
      fresh = true;
    }
    // playwright-core loads on the first browser use: it adds about 80 MB and 250 ms to a daemon that may never browse.
    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(await this.endpoint(d, port), { timeout: 10000 });
    const context = browser.contexts()[0] ?? await browser.newContext();
    // Every new document of this browser answers its cookie banner by itself (refuse first), also one that shows late.
    await context.addInitScript(consentSweep, true);
    const s = await browser.newBrowserCDPSession();
    const info = await s.send('SystemInfo.getProcessInfo');
    await s.detach();
    const pid = info.processInfo.find((p) => p.type === 'browser')?.id ?? null;
    const b = { browser, context, page: null, pid };
    browser.on('disconnected', () => { if (this.b[d] === b) delete this.b[d]; });
    this.b[d] = b;
    if (fresh && d === 'user') {
      await this.place(pid).catch((e) => this.desk.emit('error', `Cannot place the browser window: ${e.message}`));
      if (userWin && home && (await this.desk.active()) !== userWin) await this.desk.giveBack(userWin, home).catch(() => {});
    }
    return b;
  }

  // The user's browser window: on the right half of the user's current screen. Hyprland: float it there (a Wayland window cannot
  // place itself). Windows, macOS and other Linux desktops: the browser places its own window (CDP Browser.setWindowBounds).
  async place(pid) {
    if (this.os !== 'linux' || !this.desk.env('user').HYPRLAND_INSTANCE_SIGNATURE) return this.placeByCdp();
    let win;
    for (let i = 0; i < 25 && !(win = await this.hyprWindow(pid)); i++) await sleep(200);
    if (!win) throw new Error('No window found.');
    const mons = JSON.parse(await this.desk.hypr('monitors', '-j'));
    const m = mons.find((x) => x.focused) ?? mons[0];
    const sc = m.scale || 1, mw = Math.round(m.width / sc), mh = Math.round(m.height / sc);
    const w = `window = "address:${win.address}"`;
    const x = m.x + Math.round(mw / 2), y = m.y + 40, ww = Math.round(mw / 2) - 10, hh = mh - 50;
    if (!win.floating) await this.desk.hypr('dispatch', `hl.dsp.window.float({ action = "on", ${w} })`);
    await this.desk.hypr('dispatch', `hl.dsp.window.resize({ x = ${ww}, y = ${hh}, ${w} })`);
    await this.desk.hypr('dispatch', `hl.dsp.window.move({ x = ${x}, y = ${y}, ${w} })`);
  }

  async placeByCdp() {
    const page = await this.page('user');
    const a = await page.evaluate(() => ({ x: screen.availLeft ?? 0, y: screen.availTop ?? 0, w: screen.availWidth, h: screen.availHeight }));
    const s = await page.context().newCDPSession(page);
    try {
      const { windowId } = await s.send('Browser.getWindowForTarget');
      await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      const half = Math.round(a.w / 2);
      await s.send('Browser.setWindowBounds', { windowId, bounds: { left: a.x + half, top: a.y, width: a.w - half, height: a.h } });
    } finally {
      await s.detach().catch(() => {});
    }
  }

  async hyprWindow(pid) {
    const list = JSON.parse(await this.desk.hypr('clients', '-j'));
    const c = list.find((x) => x.pid === pid && /^0x[0-9a-f]+$/.test(x.address));
    return c ? { address: c.address, floating: !!c.floating, x: c.at[0], y: c.at[1], w: c.size[0], h: c.size[1] } : null;
  }

  async swayWindow(pid) {
    const tree = JSON.parse(await this.desk.exec('swaymsg', ['-s', this.desk.own.SWAYSOCK, '-r', '-t', 'get_tree'], { env: this.desk.env('own') }));
    let hit = null;
    const walk = (n) => {
      if (hit) return;
      if (n.pid === pid && n.rect) hit = { x: n.rect.x + (n.window_rect?.x ?? 0), y: n.rect.y + (n.window_rect?.y ?? 0), w: n.window_rect?.width || n.rect.width, h: n.window_rect?.height || n.rect.height };
      for (const c of [...(n.nodes ?? []), ...(n.floating_nodes ?? [])]) walk(c);
    };
    walk(tree);
    return hit;
  }

  // The tab Claude works in: the last one it used, else the last open tab, else a new one.
  async page(d, { newTab = false } = {}) {
    const b = await this.get(d);
    if (newTab || !b.page || b.page.isClosed()) {
      const open = b.context.pages();
      b.page = !newTab && open.length ? open[open.length - 1] : await b.context.newPage();
      b.page.setDefaultTimeout(ACT_MS);
      b.page.setDefaultNavigationTimeout(NAV_MS);
    }
    return b.page;
  }

  // Screen point of an element centre, or null when the window is not found.
  async point(d, page, loc) {
    await loc.scrollIntoViewIfNeeded();
    const box = await loc.boundingBox();
    if (!box) return null;
    const [outerW, outerH, innerW, innerH, sx, sy] = await page.evaluate(() => [outerWidth, outerHeight, innerWidth, innerHeight, screenX, screenY]);
    let win;
    if (this.os !== 'linux') {
      // The user's screen only: the own browser is headless. The browser knows its window rect in screen pixels.
      if (d === 'own') return null;
      win = { x: sx, y: sy, w: outerW, h: outerH };
    } else {
      const pid = this.b[d].pid;
      win = d === 'user' ? await this.hyprWindow(pid) : await this.swayWindow(pid);
    }
    if (!win) return null;
    return toScreen(box, win, { outerW, outerH, innerW, innerH });
  }

  // Show the Claude cursor at the element, then act. phase: 'click' or 'type'.
  async cursorTo(d, page, loc, phase) {
    const p = await this.point(d, page, loc).catch(() => null);
    if (!p) return;
    if (d === 'user') {
      this.desk.userUsed = true;
      this.desk.emit('cursor', { desktop: 'user', ...p, phase: 'move' });
      await sleep(GLIDE_MS);
      this.desk.emit('cursor', { desktop: 'user', ...p, phase });
    } else {
      this.desk.ownCursor = p;
      this.desk.emit('cursor', { desktop: 'own', ...p, phase });
    }
  }

  // After an action: Playwright waits for a navigation it started to commit; then wait for the new page's DOM.
  // readyState, not the load event: a page from the back-forward cache fires no load events.
  async settle(page) {
    await page.waitForFunction(() => document.readyState !== 'loading', null, { timeout: NAV_MS, polling: 50 }).catch(() => {});
  }

  // Answer a cookie banner in the page and its frames (consentSweep: refuse first, accept last). Bounded in time
  // (CONSENT_MS, CONSENT_OPEN_MS while a settings layer opens), never throws. Returns "rejected", "accepted" or false.
  // wait = after a page load: banners often show a moment after it, so look again until the page has been complete for
  // CONSENT_QUIET_MS.
  async consent(page, { wait = false } = {}) {
    let until = Date.now() + CONSENT_MS, opened = false;
    let hit = false, readyAt = null;
    // Each frame answers when it can: a slow ad frame must not hide the answer of the banner frame.
    const seen = [];
    for (let left = CONSENT_MS; left > 0 && !hit; left = until - Date.now()) {
      let timer;
      const all = Promise.all(page.frames().map((f) => f.evaluate(consentSweep, false).then((v) => { seen.push(v); }, () => {})));
      await Promise.race([all, new Promise((res) => { timer = setTimeout(res, Math.min(left, 400)); })]);
      clearTimeout(timer);
      const r = seen.splice(0);
      hit = ['rejected', 'accepted'].find((k) => r.includes(k)) ?? false;
      if (!opened && r.includes('opened')) { opened = true; until = Date.now() + CONSENT_OPEN_MS; }
      if (hit || (!wait && !opened)) break;
      if (await page.evaluate(() => document.readyState === 'complete').catch(() => false)) {
        readyAt ??= Date.now();
        if (!opened && Date.now() - readyAt >= CONSENT_QUIET_MS) break;
      }
      await sleep(Math.min(150, Math.max(0, until - Date.now())));
    }
    // The banner's own script removes it: give it a moment before the snapshot.
    if (hit) await sleep(200);
    return hit;
  }

  // A bot check (a page with no title, a script and little else) loads the real page a few seconds later: wait until
  // the main frame stops navigating, at most CHECK_MS.
  async botCheck(page) {
    const check = await page.evaluate(() => !document.title && !!document.querySelector('script') && document.querySelectorAll('*').length < 80)
      .catch(() => false);
    if (!check) return;
    const until = Date.now() + CHECK_MS;
    let quiet = CHECK_MS;
    for (;;) {
      const left = until - Date.now();
      if (left <= 0) break;
      const nav = await page.waitForEvent('framenavigated', { predicate: (f) => f === page.mainFrame(), timeout: Math.min(quiet, left) })
        .then(() => true, () => false);
      if (!nav) break;
      quiet = 800;
    }
    await this.settle(page);
  }

  // What the model reads of a page: secrets masked (the values of password fields, keys, cards), then cut.
  async snapshot(d, page) {
    page ??= await this.page(d);
    const [snap, secrets] = await Promise.all([page.ariaSnapshot({ mode: 'ai' }), this.secrets(page)]);
    return cut(redact(`Title: ${await page.title()}\nURL: ${page.url()}\n\n${snap}`, secrets));
  }

  // The password field values of all frames, raw and as a snapshot or JSON writes them (escaped).
  async secrets(page) {
    const lists = await Promise.all(page.frames().map((f) => timed(f.evaluate(secretFieldValues), ACT_MS).catch(() => [])));
    return lists.flat().flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]);
  }

  locator(page, ref) {
    if (typeof ref !== 'string' || !/^[a-z]?\d+(?:[a-z]\d+)*$/i.test(ref)) throw new Error(`Bad ref: ${ref}. Use a ref from the snapshot, like e12.`);
    return page.locator(`aria-ref=${ref}`);
  }

  async open(d, url, { newTab = false } = {}) {
    const page = await this.page(d, { newTab });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await this.botCheck(page);
    // Wait for a late banner only on the first visit of a host; later its consent cookie is set, and the init script
    // still answers any banner that shows late.
    const host = `${d}:${new URL(page.url()).host}`, first = !this.hosts.has(host);
    this.hosts.add(host);
    return this.withConsent(d, page, first);
  }

  async withConsent(d, page, wait = false) {
    const r = await this.consent(page, { wait });
    const snap = await this.snapshot(d, page);
    const note = { rejected: 'Cookie banner: optional cookies refused.', accepted: 'Cookie banner accepted: it had no way to refuse.' }[r];
    return note ? `${note}\n${snap}` : snap;
  }

  async click(d, ref) {
    const page = await this.page(d);
    const loc = this.locator(page, ref);
    await this.cursorTo(d, page, loc, 'click');
    await loc.click();
    await this.settle(page);
    return this.withConsent(d, page);
  }

  // confirmed: the user already allowed this call in the safety pill (src/tools.js), so a password field asks no more.
  async type(d, ref, text, submit = false, { confirmed = false } = {}) {
    const page = await this.page(d);
    const loc = this.locator(page, ref);
    const secret = await loc.evaluate((e) => e.tagName === 'INPUT' && (e.type === 'password'
      || /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i.test(e.getAttribute('autocomplete') || '')));
    // Only a plain true allows it: a hook that throws or answers anything else is a no.
    const ask = { kind: 'secret_field', desktop: d, site: new URL(page.url()).host };
    if (secret && !confirmed && (await Promise.resolve().then(() => this.confirm(ask)).catch(() => false)) !== true) {
      throw new Error('Typing into a password field needs your confirmation. The field is unchanged: ask the user to type it.');
    }
    await this.cursorTo(d, page, loc, 'type');
    await loc.fill(text);
    const note = secret ? `${SECRET_TYPED}\n` : '';
    if (!submit) return note + await this.snapshot(d, page);
    await loc.press('Enter');
    await this.settle(page);
    return note + await this.withConsent(d, page);
  }

  async press(d, key) {
    const page = await this.page(d);
    await page.keyboard.press(key);
    await this.settle(page);
    return this.withConsent(d, page);
  }

  async scroll(d, direction) {
    const page = await this.page(d);
    const by = await page.evaluate((down) => { const dy = Math.round(innerHeight * 0.8) * (down ? 1 : -1); scrollBy(0, dy); return scrollY; }, direction === 'down');
    return `Scrolled ${direction}. Page scroll position: ${Math.round(by)} px.`;
  }

  async back(d) {
    const page = await this.page(d);
    const url = page.url();
    await page.goBack({ waitUntil: 'commit' });
    if (page.url() === url) throw new Error('There is no earlier page in this tab.');
    await this.settle(page);
    return this.withConsent(d, page);
  }

  async evaluate(d, js) {
    if (SECRET_JS.test(js)) throw new Error('Pilot does not read password fields. Use web_snapshot for the page.');
    const page = await this.page(d);
    const v = await evalIsolated(page, js);
    return cut(redact(v === undefined ? 'undefined' : JSON.stringify(v, null, 1), await this.secrets(page)));
  }

  // Stop the connections (Chrome keeps running and is reused by the next Web).
  async close() {
    for (const b of Object.values(this.b)) await b.browser.close().catch(() => {});
    this.b = {};
  }
}
