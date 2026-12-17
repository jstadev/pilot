// The confirmation pill (SPEC.md "Confirmations"): a high-risk action of the agent waits here for Allow or Deny.
// It shows in the pill and in the panel window. Allow needs a pointer click once the pill has shown for ARM_MS, or
// Alt+A: Enter and Space never allow, so a key meant for another window cannot say yes. Escape denies.
// Kill switch (freefall safety/killswitch.py): Escape twice within 1 s in a focused Pilot window stops the agent and the mic.
const pilot = window.pilot;
const view = new URLSearchParams(location.search).get('view');
const ARM_MS = 500, ESC_MS = 1000;
const ID = /^[0-9a-f]{32}$/;
const RISK = { send: 'Send', delete: 'Delete', pay: 'Payment', secret: 'Password', publish: 'Publish', install: 'Install', command: 'Command', close: 'Close' };
// The UI language: app.js passes its translator once hello brings the strings. A pill before that shows English.
let t = null;
export const useTranslator = (fn) => { t = fn; };
const say = (key, english) => (t ? t(key) : english);

let open = null, lastEsc = -Infinity;
const node = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el; };

// The question in the UI language (SPEC.md "Confirmations": key and params of the confirm event), or null: English UI,
// no translator yet, an unknown key or a param that does not fit. Then the English text of the event shows.
// Params are page and app text: they fill slots of the template and reach the page only by textContent.
const KEY = /^[A-Za-z]{1,30}$/;
const PARAMS = new Set(['host', 'app', 'button', 'field', 'combo', 'key', 'role', 'x', 'y', 'ref', 'id', 'file', 'detail', 'where', 'place']);
export function localText(ev, pill) {
  const lang = document.documentElement.lang;
  if (!t || !lang || lang === 'en' || typeof ev.key !== 'string' || !KEY.test(ev.key)) return null;
  const q = `confirm.q.${ev.key}`, p = ev.params ?? {};
  if (t(q) === q || typeof p !== 'object' || Array.isArray(p)) return null;
  for (const [k, v] of Object.entries(p)) if (!PARAMS.has(k) || typeof v !== 'string' || v.length > 200) return null;
  const vars = { ...p, host: p.host ?? t(p.place === 'window' ? 'confirm.theWindow' : 'confirm.thePage'),
    app: p.app ?? t('confirm.theWindow'), where: p.where === 'user' ? t('confirm.onScreen') : '' };
  const text = t(q, vars);
  return pill ? text : [text, t(`confirm.why.${ev.risk}`), p.detail].filter(Boolean).join(' ');
}

// The pill has room for one short line: the sentence without "The agent wants to", as a question.
export const shortText = (text) => {
  const first = text.replace(/^The agent wants to /, '').split(/\.(?:\s|$)/)[0];
  return first.charAt(0).toUpperCase() + first.slice(1) + '?';
};

function show(ev) {
  hide();
  const box = node('div', `confirm ${view}`);
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-label', localText(ev, false) ?? ev.text);
  const label = node('span', 'confirm-risk', say(`confirm.risk.${ev.risk}`, RISK[ev.risk]));
  const local = localText(ev, view === 'pill');
  const text = node('div', 'confirm-text', local ?? (view === 'pill' ? shortText(ev.text) : ev.text));
  text.title = localText(ev, false) ?? ev.text;
  const deny = node('button', 'confirm-deny', say('confirm.deny', 'Deny'));
  const allow = node('button', 'confirm-allow', say('confirm.allow', 'Allow'));
  allow.title = say('confirm.allowHint', 'Click, or press Alt+A');
  allow.disabled = true;
  const answer = (yes) => {
    if (open?.id !== ev.id) return;
    pilot.send({ cmd: 'confirm', id: ev.id, allow: yes });
    hide();
  };
  deny.addEventListener('click', () => answer(false));
  // A click from the keyboard (Enter or Space on the focused button) has detail 0.
  allow.addEventListener('click', (e) => { if (e.detail > 0 && open?.armed) answer(true); });
  box.append(label, text, node('div', 'confirm-actions'));
  box.lastChild.append(deny, allow);
  document.body.append(box);
  open = { id: ev.id, box, armed: false, answer, timer: setTimeout(() => { if (open?.id === ev.id) { open.armed = true; allow.disabled = false; } }, ARM_MS) };
  deny.focus({ preventScroll: true });
}

function hide() {
  if (!open) return;
  clearTimeout(open.timer);
  open.box.remove();
  open = null;
}

// Capture phase: the pill's answer keys come before the view's own Escape (which closes the panel).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.repeat) {
    const now = performance.now();
    if (now - lastEsc <= ESC_MS) { lastEsc = -Infinity; pilot.send({ cmd: 'stop' }); }
    else lastEsc = now;
    if (open) { e.preventDefault(); e.stopImmediatePropagation(); open.answer(false); }
    return;
  }
  if (open && e.altKey && e.code === 'KeyA' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); if (open.armed) open.answer(true); }
}, true);

if (view === 'pill' || view === 'panel') {
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = 'confirm.css';
  document.head.append(css);
  // Every field is checked: an event that does not fit is dropped.
  pilot.onEvent((ev) => {
    if (ev?.ev === 'confirm' && typeof ev.id === 'string' && ID.test(ev.id) && typeof ev.text === 'string' && ev.text.length <= 400 && Object.hasOwn(RISK, ev.risk)) show(ev);
    else if (ev?.ev === 'confirmed' && ev.id === open?.id) hide();
  });
}
