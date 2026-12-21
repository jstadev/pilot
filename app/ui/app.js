// The Pilot UI. One page; ?view= picks the window: pill, panel, settings, popups, cursor, peek, firstrun. It reads the
// core's events (SPEC.md) and sends control commands through window.pilot (preload.cjs). Text goes in by textContent.
import { MODEL_ID, PROVIDER_GROUPS, answerMs, basic, hotkeyFrom, keyLabel, nextLang, providerError, providerGroup, providerName, shownWords, stepScale, typingMs, words } from './lib.js';
import { choice, setting, translator } from './i18n.js';
import './killswitch.js';
import './history.js';

const pilot = window.pilot;
const view = new URLSearchParams(location.search).get('view');
const root = document.getElementById('root');
const listeners = [];
let hello = null, state = null, settings = null;
// The UI language: app/main.js reads the strings of app/ui/i18n and sends them in hello (the page loads no files).
let t = translator({});

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.filter((x) => x != null));
  return el;
}
const ICONS = {
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  stop: 'M6 6h12v12H6z',
  plus: 'M12 5v14M5 12h14',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  close: 'M6 6l12 12M18 6L6 18',
  send: 'M5 12h14M13 6l6 6-6 6',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  power: 'M12 3v9M6.3 6.3a8 8 0 1 0 11.4 0',
  back: 'M15 5l-7 7 7 7',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  again: 'M20 12a8 8 0 1 1-2.5-5.8M20 4v5h-5',
  info: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 11v5.5M12 7.5v.5',
  dots: 'M5.5 12h1M11.5 12h1M17.5 12h1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}
const iconButton = (name, label, onclick) => h('button', { title: label, 'aria-label': label, on: { click: onclick } }, icon(name));
const send = (msg) => pilot.send(msg);
const close = () => pilot.call('close');
const header = (title) => h('div', { class: 'head' }, h('h1', { text: title }), iconButton('close', t('close'), close));

function placeholder() {
  if (!state) return t('status.starting');
  if (state.voice === 'transcribing') return t('status.transcribing');
  if (state.listening) return t(state.mode === 'dictate' ? 'status.listeningDictate' : 'status.listening');
  if (state.agent === 'thinking') {
    const name = providerName(settings?.values);
    return name ? t('status.waitingFor', { name }) : t('status.waitingAgent');
  }
  if (state.agent === 'acting') return t('status.working');
  const talk = settings?.values.keys?.talk;
  return talk ? t('status.pressTalk', { key: keyLabel(talk) }) : t('status.clickMic');
}
function applyLineHeight() {
  const v = settings?.values.lineHeight;
  if (typeof v === 'number') document.documentElement.style.setProperty('--line', String(v));
}

// ---- Pill ----
// The liquid glass capsule with the Orb and no text (style.css .pill). The core colour is the state: idle, listening (a
// ring breathes with the mic level), working (an arc turns), done (3 s after a finished request). A click opens the
// panel; a drag moves the window (the page sends the new position, so a click and a drag both reach the page).
const DONE_MS = 3000, DRAG_PX = 4;
function pill() {
  let finished = false, doneTimer = null;
  const ring = h('i', { class: 'ring' }), arc = h('i', { class: 'arc' });
  const el = h('button', { class: 'pill', 'aria-label': 'Pilot' }, h('i', { class: 'glow' }), ring, arc, h('i', { class: 'core' }));
  root.append(el);
  const orb = () => (state?.listening ? 'listening' : state && (state.agent !== 'idle' || state.voice === 'transcribing') ? 'working' : finished ? 'done' : 'idle');
  const draw = () => {
    const o = orb();
    el.dataset.state = o;
    // The tooltip names the state; "done" and "idle" both read as ready.
    el.title = !state ? t('status.starting') : o === 'listening' ? t('status.listening') : o === 'working' ? t('status.working') : t('tray.ready');
  };
  listeners.push((ev) => {
    if (ev.ev === 'level') { const l = Math.min(1, ev.rms * 2.2); el.style.setProperty('--level', l.toFixed(2)); }
    if (ev.ev === 'state') { if (!ev.listening) el.style.setProperty('--level', '0'); microphone(ev.listening); }
    if (ev.ev === 'done' && ev.ok === true) { finished = true; clearTimeout(doneTimer); doneTimer = setTimeout(() => { finished = false; draw(); }, DONE_MS); }
    draw();
  });
  // A press that moves less than DRAG_PX is a click. A bigger move drags the window from where it started.
  let grab = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    grab = { x: e.screenX, y: e.screenY, wx: window.screenX, wy: window.screenY, moved: false };
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!grab) return;
    const dx = e.screenX - grab.x, dy = e.screenY - grab.y;
    if (!grab.moved && Math.abs(dx) + Math.abs(dy) < DRAG_PX) return;
    grab.moved = true;
    pilot.call('drag', Math.round(grab.wx + dx), Math.round(grab.wy + dy));
  });
  el.addEventListener('pointerup', () => { if (!grab) return; const moved = grab.moved; grab = null; if (!moved) pilot.call('open', 'panel'); });
  el.addEventListener('pointercancel', () => { grab = null; });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pilot.call('open', 'panel'); } });
  draw();
  if (hello.push) { reportMics(); navigator.mediaDevices.addEventListener('devicechange', reportMics); }
}

// The microphones of this computer for the micDevice choices (SPEC.md micDevice). The browser's own "default" and
// "communications" entries are not devices.
async function reportMics() {
  try {
    const list = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'audioinput' && d.deviceId && !['default', 'communications'].includes(d.deviceId))
      .map((d) => ({ id: d.deviceId, label: d.label }));
    await pilot.call('mics', list);
  } catch { /* no list: the choices keep the system default */ }
}

// The renderer records only when the core takes pushed audio (voice.feed); otherwise the core records by itself.
let capture = null;
async function microphone(on) {
  if (!hello?.push || on === !!capture) return;
  if (!on) { const c = capture; capture = null; (await c)?.stop(); return; }
  capture = (async () => {
    const device = settings?.values.micDevice;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      ...(device && device !== 'default' && { deviceId: { exact: device } }) } });
    // The device names come with the microphone permission: the list goes to the core again with them.
    reportMics();
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule('mic-worklet.js');
    const node = new AudioWorkletNode(ctx, 'pilot-mic');
    node.port.onmessage = (e) => pilot.mic(e.data);
    ctx.createMediaStreamSource(stream).connect(node);
    return { stop: () => { for (const t of stream.getTracks()) t.stop(); ctx.close(); } };
  })().catch((e) => {
    capture = null;
    listeners.forEach((fn) => fn({ ev: 'error', source: 'audio', message: t('mic.failed', { error: e.message }) }));
    send({ cmd: 'listen', on: false });
    return null;
  });
}

// ---- Panel ----
// One glass panel that grows up from the pill (SPEC.md "The app window"): the message capsule, the latest result as a card
// with Copy and Run again, up to 3 earlier results as rows, four live capsules and a hint; the round "..." capsule turns the
// panel into All settings (settingsView below, the same page) and Back returns. Only results and the words of the user show:
// no action, no reasoning, no error. The main process closes the window on Esc (here) and when it loses the focus.
const RESULTS = 4, HINTS = 3;
// The typing effect: off by the setting or by a system request for less motion.
const typingOn = () => settings?.values.typingEffect !== false && !matchMedia('(prefers-reduced-motion: reduce)').matches;
// Types `text` into `el` word by word, with a caret while it types; `done` runs at the end. Returns a function that stops it.
function typeInto(el, text, done = () => {}) {
  const list = words(text);
  if (!typingOn() || list.length < 1) { el.textContent = text; done(); return () => {}; }
  const caret = h('span', { class: 'caret' }), began = performance.now();
  let frame = 0;
  const step = () => {
    const n = shownWords(performance.now() - began, list.length);
    el.textContent = list.slice(0, n).join('');
    if (n < list.length) { el.append(caret); frame = requestAnimationFrame(step); } else done();
  };
  el.textContent = '';
  step();
  return () => { cancelAnimationFrame(frame); caret.remove(); };
}
function panel() {
  const results = (hello.results ?? []).slice(-RESULTS).reverse(); // newest first: { text, ask }
  let lastAsk = [...(hello.log ?? [])].reverse().find((l) => l.kind === 'you' || l.kind === 'typed')?.text ?? '';
  let stopTyping = () => {}, mode = 'spot';
  const running = () => !!state && (state.agent !== 'idle' || state.voice === 'transcribing');
  const send = (msg) => pilot.send(msg);
  const set = (key, value) => send({ cmd: 'set', key, value });
  const values = () => settings?.values ?? null;

  // The message capsule.
  const dot = h('i', { class: 'dot' });
  const input = h('input', { placeholder: t('panel.typeMessage'), 'aria-label': t('panel.message'), maxlength: '8000' });
  const submit = () => { const v = input.value.trim(); if (v) { send({ cmd: 'send', text: v }); input.value = ''; } };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const mic = h('button', { class: 'round', title: t('panel.mic'), 'aria-label': t('panel.mic') }, icon('mic'));
  // A tap toggles the mic; a press held for 0.45 s listens while it lasts.
  let held = null;
  mic.addEventListener('pointerdown', (e) => { if (e.button === 0) held = { was: !!state?.listening, at: performance.now() }; if (held && !held.was) send({ cmd: 'listen', on: 'toggle' }); });
  mic.addEventListener('pointerup', () => { if (held && (held.was || performance.now() - held.at > 450)) send({ cmd: 'listen', on: 'toggle' }); held = null; });
  mic.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); send({ cmd: 'listen', on: 'toggle' }); } });
  const stop = h('button', { class: 'round solid-accent', title: t('panel.stop'), 'aria-label': t('panel.stop'), hidden: '', on: { click: () => send({ cmd: 'stop' }) } }, icon('stop'));
  const msgcap = h('div', { class: 'msgcap' }, dot, input, mic, stop);

  // The results.
  const ask = h('div', { class: 'askline' });
  const rtext = h('div', { class: 'rtext', 'aria-live': 'polite' });
  const copyBtn = h('button', { class: 'round small', title: t('panel.copy'), 'aria-label': t('panel.copy') }, icon('copy'));
  copyBtn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(results[0].text); } catch { return; }
    copyBtn.replaceChildren(icon('check'));
    setTimeout(() => copyBtn.replaceChildren(icon('copy')), 1200);
  });
  const again = h('button', { class: 'round small', title: t('panel.again'), 'aria-label': t('panel.again'), on: { click: () => { if (results[0]?.ask) send({ cmd: 'send', text: results[0].ask }); } } }, icon('again'));
  const rcard = h('div', { class: 'rcard' }, rtext, h('div', { class: 'racts' }, copyBtn, again));
  const prev = h('div', { class: 'rows-prev' });
  const resultBox = h('div', { class: 'results', style: 'display:flex;flex-direction:column;gap:8px' }, ask, rcard, prev);
  const empty = h('div', { class: 'emptynote', text: t('panel.empty') });

  // The live capsules.
  const cap = (label) => { const value = h('b'), el = h('button', { class: 'cap' }, h('small', { text: label }), value); return { el, value }; };
  const voice = cap(t('cap.voice')), lang = cap(t('cap.language')), size = cap(t('cap.popup')), modeCap = cap(t('cap.mode'));
  voice.el.addEventListener('click', () => { if (values()) set('voiceReply', !values().voiceReply); });
  const langName = (v) => (v === 'el' ? t('lang.el') : v === 'mix' ? `${t('lang.el')}+${t('lang.en')}` : v === 'auto' ? t('cap.auto')
    : (settings?.options?.lang ?? []).find((o) => o.value === v)?.label ?? v);
  // A tap cycles Greek, Greek and English, Auto; a long press lists every language.
  const list = h('ul', { class: 'langlist', role: 'listbox', 'aria-label': t('cap.language'), hidden: '' });
  let pressTimer = null, long = false;
  lang.el.addEventListener('pointerdown', () => { long = false; pressTimer = setTimeout(() => { long = true; showLangs(!list.hidden ? false : true); }, 450); });
  lang.el.addEventListener('pointerup', () => clearTimeout(pressTimer));
  lang.el.addEventListener('click', () => { if (long) return; if (values()) set('lang', nextLang(values().lang)); });
  function showLangs(on) {
    list.hidden = !on;
    if (!on) return;
    const choices = settings?.options?.lang ?? [];
    list.replaceChildren(...choices.map((o) => h('li', { role: 'option', class: o.value === values()?.lang ? 'sel' : '', 'aria-selected': String(o.value === values()?.lang), text: choice(t, 'lang', o, document.documentElement.lang || 'en').label,
      on: { mousedown: (e) => { e.preventDefault(); set('lang', o.value); list.hidden = true; } } })));
  }
  const minus = h('i', { text: '−', role: 'button', 'aria-label': t('settings.less', { label: t('cap.popup') }) });
  const plus = h('i', { text: '+', role: 'button', 'aria-label': t('settings.more', { label: t('cap.popup') }) });
  const scaleText = h('span');
  size.value.classList.add('steps');
  size.value.append(minus, scaleText, plus);
  const step = (d) => { if (values()) { const n = stepScale(values().popupScale, d); if (n !== values().popupScale) set('popupScale', n); } };
  minus.addEventListener('click', (e) => { e.stopPropagation(); step(-1); });
  plus.addEventListener('click', (e) => { e.stopPropagation(); step(1); });
  size.el.addEventListener('click', () => {});
  modeCap.el.addEventListener('click', () => send({ cmd: 'mode', mode: state?.mode === 'agent' ? 'dictate' : 'agent' }));
  const more = h('button', { class: 'round more', title: t('panel.all'), 'aria-label': t('panel.all'), on: { click: () => view('settings') } }, icon('dots'));
  const caps = h('div', { class: 'caps' }, voice.el, lang.el, size.el, modeCap.el, more);

  // The hint rotates among three examples.
  const hint = h('div', { class: 'hint' });
  let hintAt = 0;
  const hintText = () => { hint.textContent = t(`hint.${hintAt + 1}`); };
  setInterval(() => { if (mode !== 'spot' || document.hidden) return; hint.classList.add('fade'); setTimeout(() => { hintAt = (hintAt + 1) % HINTS; hintText(); hint.classList.remove('fade'); }, 250); }, 9000);

  const spot = h('div', { class: 'spot', style: 'display:contents' }, msgcap, resultBox, empty, caps, hint, list);
  const card = h('div', { class: 'glass glass-card' }, spot);
  root.append(card);
  const pane = h('div', { class: 'pane', hidden: '' });
  card.append(pane);
  let settingsBuilt = false;
  function view(next) {
    mode = next;
    spot.hidden = next !== 'spot';
    spot.style.display = next === 'spot' ? 'contents' : 'none';
    pane.hidden = next !== 'settings';
    card.classList.toggle('on-settings', next === 'settings');
    if (next === 'settings' && !settingsBuilt) { settingsBuilt = true; settingsView(pane, () => view('spot')); }
    if (next === 'spot') input.focus();
    list.hidden = true;
    fit();
  }
  // The window is as tall as the card: the main process keeps its bottom edge above the pill.
  let lastH = 0;
  function fit() {
      const hgt = card.classList.contains('on-settings') ? 700 : Math.ceil(card.offsetHeight) + 16;
    if (hgt === lastH) return;
    lastH = hgt;
    pilot.call('resize', hgt);
  }
  new ResizeObserver(() => { if (mode === 'spot') fit(); }).observe(card);

  function drawResults() {
    const first = results[0];
    const busy = running();
    resultBox.hidden = !first && !busy;
    empty.hidden = !!first || busy;
    ask.hidden = !lastAsk;
    ask.textContent = lastAsk;
    rcard.classList.toggle('running', busy);
    rcard.querySelector('.racts').hidden = !first;
    rtext.hidden = !first;
    again.disabled = !first?.ask;
    prev.replaceChildren(...results.slice(1, RESULTS).map((r) => {
      const b = h('button', { class: 'prev', text: r.text, 'aria-expanded': 'false' });
      b.addEventListener('click', () => { b.classList.toggle('open'); b.setAttribute('aria-expanded', String(b.classList.contains('open'))); fit(); });
      return b;
    }));
  }
  function drawState() {
    const o = state?.listening ? 'listening' : running() ? 'working' : dot.dataset.state === 'done' ? 'done' : 'idle';
    dot.dataset.state = o;
    mic.classList.toggle('rec', !!state?.listening);
    mic.setAttribute('aria-pressed', String(!!state?.listening));
    stop.hidden = !running();
    mic.hidden = running();
    input.placeholder = state?.listening ? placeholder() : t('panel.typeMessage');
    modeCap.value.textContent = t(state?.mode === 'dictate' ? 'panel.dictate' : 'panel.agent');
    drawResults();
  }
  function drawSettings() {
    const v = values();
    voice.value.textContent = v ? t(v.voiceReply ? 'cap.on' : 'cap.off') : '';
    voice.value.classList.toggle('on', !!v?.voiceReply);
    lang.value.textContent = v ? langName(v.lang) : '';
    scaleText.textContent = v ? `${Number(v.popupScale).toFixed(1)}×` : '';
    applyLineHeight();
    if (v && typeof v.popupScale === 'number') document.documentElement.style.setProperty('--pop-scale', String(v.popupScale));
  }
  listeners.push((ev) => {
    if (ev.ev === 'settings') drawSettings();
    else if (ev.ev === 'state') drawState();
    else if (ev.ev === 'log' && (ev.kind === 'you' || ev.kind === 'typed')) { lastAsk = ev.text; drawResults(); }
    else if (ev.ev === 'done' && ev.ok === true && ev.summary) {
      results.unshift({ text: ev.summary, ask: lastAsk });
      results.length = Math.min(results.length, RESULTS);
      dot.dataset.state = 'done';
      setTimeout(() => { dot.dataset.state = state?.listening ? 'listening' : running() ? 'working' : 'idle'; }, 3000);
      stopTyping();
      stopTyping = typeInto(rtext, ev.summary);
      drawState();
    }
    if (ev.ev === 'level') dot.style.setProperty('--level', String(ev.rms));
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && mode === 'spot') { if (!list.hidden) list.hidden = true; else close(); }
  });
  hintText();
  drawSettings();
  drawState();
  if (results[0]) rtext.textContent = results[0].text;
  input.focus();
  window.addEventListener('focus', () => { if (mode === 'spot') input.focus(); });
}

// ---- Settings ----
// The rows come from the schema of the `settings` event (src/settings.js): a new setting shows here with no change.
let recording = null; // the shortcut row that waits for a key press
let openList = null; // the dropdown whose list is open
function closeList() { openList?.close(); openList = null; }
// A dropdown in the app's theme (never the native select popup). Keys: Enter, Space or Down open it; Up and Down move;
// Enter or Space picks; Escape or Tab closes.
function dropdown(label, value, choices, onPick) {
  const current = choices.find((c) => c.value === value);
  const btn = h('button', { class: 'dd', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': label },
    h('span', { text: current?.label ?? String(value) }), h('i', { class: 'caret' }));
  const wrap = h('div', { class: 'ddwrap' }, btn);
  let list = null, at = 0;
  const mark = () => list && [...list.querySelectorAll('[role=option]')].forEach((li, i) => { li.classList.toggle('at', i === at); if (i === at) li.scrollIntoView({ block: 'nearest' }); });
  const pick = (i) => { closeList(); btn.focus(); if (choices[i].value !== value) onPick(choices[i].value); };
  const me = {
    close() { list?.remove(); list = null; btn.setAttribute('aria-expanded', 'false'); },
    open() {
      closeList();
      at = Math.max(0, choices.findIndex((c) => c.value === value));
      // A choice with a `group` label starts a new heading when the group changes (the provider picker).
      list = h('ul', { class: 'ddlist', role: 'listbox', 'aria-label': label }, ...choices.flatMap((c, i) => [
        c.group && c.group !== choices[i - 1]?.group ? h('li', { role: 'presentation', class: 'ddgroup', text: c.group }) : null,
        h('li', { role: 'option', 'aria-selected': String(c.value === value), class: c.value === value ? 'sel' : '', text: c.label,
          on: { mousedown: (e) => { e.preventDefault(); pick(i); }, mousemove: () => { at = i; mark(); } } })].filter(Boolean)));
      wrap.append(list);
      btn.setAttribute('aria-expanded', 'true');
      openList = me;
      mark();
    },
  };
  btn.addEventListener('click', () => (list ? closeList() : me.open()));
  btn.addEventListener('blur', () => { if (openList === me) closeList(); });
  btn.addEventListener('keydown', (e) => {
    if (!list) { if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); me.open(); } return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = (at + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length; mark(); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); at = e.key === 'Home' ? 0 : choices.length - 1; mark(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(at); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeList(); }
    else if (e.key === 'Tab') closeList();
  });
  return wrap;
}
const mb = (n) => t('settings.mb', { n });

// ---- Providers (src/providers/catalog.js, sent as `providers` in the settings event) ----
// The model list of each provider in this window: 'loading', { error } or [{ value, label }]; none = not read yet.
const modelLists = new Map();
// A key saved or removed in this window, over the `keys` of the last settings event (which may come later or never).
const keyNow = new Map();
const catalog = () => (Array.isArray(settings?.providers) ? settings.providers : []);
const entry = (id) => catalog().find((p) => p.id === id) ?? null;
const keySaved = (id) => (keyNow.has(id) ? keyNow.get(id) : settings?.keys?.[id] === true);
// A provider failure in plain words: a known kind in the UI language, else the text as it came (shown by textContent).
function providerSays(p, text) {
  const kind = providerError(text);
  return kind ? t(`provider.err.${kind}`, { name: p.name }) : typeof text === 'string' && text ? text : t('provider.err.failed');
}
// Names only, in the groups of PROVIDER_GROUPS; the catalog order stays inside a group.
function providerPicker(value, onPick) {
  const allowed = Array.isArray(settings?.options?.provider) ? settings.options.provider.map((o) => o.value) : null;
  const list = catalog().filter((p) => !allowed || allowed.includes(p.id))
    .sort((a, b) => PROVIDER_GROUPS.indexOf(providerGroup(a)) - PROVIDER_GROUPS.indexOf(providerGroup(b)));
  return dropdown(t('set.provider'), value, list.map((p) => ({ value: p.id, label: p.name, group: t(`provider.group.${providerGroup(p)}`) })), onPick);
}
function fetchModels(id, redraw) {
  modelLists.set(id, 'loading');
  pilot.call('models', id).then((r) => {
    const list = Array.isArray(r) ? r : r?.models;
    modelLists.set(id, r?.error || !Array.isArray(list) ? { error: r?.error ?? null }
      : list.filter((m) => typeof m?.id === 'string' && MODEL_ID.test(m.id)).slice(0, 500)
        .map((m) => ({ value: m.id, label: typeof m.label === 'string' && m.label.trim() ? m.label.slice(0, 200) : m.id })));
    redraw();
  });
}
// The settings window and panel show the help after a tap on (i); the first-run steps show only the rows.
let tapHelp = false;
const provRow = (key, label, help, ...ctl) => {
  const el = h('div', { class: 'row wrap', 'data-key': key }, h('div', { class: 'name' }, h('span', { text: label }), h('small', { text: help })), h('div', { class: 'ctl' }, ...ctl));
  if (help && tapHelp) {
    const b = h('button', { class: 'info', type: 'button', title: t('settings.info'), 'aria-label': t('settings.info'), 'aria-expanded': 'false' }, icon('info'));
    b.addEventListener('click', () => { el.classList.toggle('open'); b.setAttribute('aria-expanded', String(el.classList.contains('open'))); });
    el.querySelector('.name > span').append(b);
  }
  return el;
};
// The key of a provider: a password field, and after a save only "Key saved" and Remove. The key never comes back.
function keyRow(p, { say, redraw }) {
  const help = t(p.kind !== 'compat' ? 'provider.keyHelpSub' : p.key === 'required' ? 'provider.keyHelp' : 'provider.keyHelpOptional', { name: p.name });
  const get = p.keyUrl ? h('a', { href: p.keyUrl, text: t('provider.getKey'), on: { click: async (e) => {
    e.preventDefault();
    const r = await pilot.call('openKeyPage', p.id);
    if (r?.error) say(r.error);
  } } }) : null;
  if (keySaved(p.id)) {
    return provRow('apiKey', t('first.key'), help, h('span', { class: 'dim', text: t('provider.keySaved') }), h('button', { text: t('settings.remove'), on: { click: async () => {
      const r = await pilot.call('logout', p.id);
      if (r?.error) return say(providerSays(p, r.error));
      keyNow.set(p.id, false);
      modelLists.delete(p.id);
      redraw();
    } } }), get);
  }
  const input = h('input', { class: 'text', type: 'password', 'aria-label': t('provider.keyFor', { name: p.name }), placeholder: t('first.keyPlaceholder'),
    maxlength: '400', autocomplete: 'off', spellcheck: 'false' });
  const btn = h('button', { text: t('provider.saveKey') });
  const save = async () => {
    const v = input.value.trim();
    input.value = '';
    if (!v) return;
    if (!/^\S{8,400}$/.test(v)) return say(t('provider.keyInvalid'));
    btn.disabled = true;
    const r = await pilot.call('login', p.id, { method: 'apiKey', apiKey: v });
    btn.disabled = false;
    if (r?.error) return say(providerSays(p, r.error));
    if (!r?.signedIn) return say(t('provider.keyNotSaved'));
    keyNow.set(p.id, true);
    modelLists.delete(p.id);
    redraw();
  };
  btn.addEventListener('click', save);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  return provRow('apiKey', t('first.key'), help, input, btn, get);
}
// The server address of a local provider or Custom, prefilled with the catalog address (empty = that address).
function baseUrlRow(p, { set }) {
  const now = settings?.values.baseUrl || p.baseUrl;
  const input = h('input', { class: 'text', 'aria-label': t('provider.baseUrl'), placeholder: 'http://127.0.0.1:8080/v1', maxlength: '300',
    autocomplete: 'off', spellcheck: 'false', value: now });
  const commit = () => {
    const v = input.value.trim();
    if (v === now) return;
    modelLists.delete(p.id);
    set('baseUrl', v === p.baseUrl ? '' : v);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });
  input.addEventListener('change', commit);
  return provRow('baseUrl', t('provider.baseUrl'), t('provider.baseUrlHelp'), input);
}
// The model of an OpenAI-compatible provider: the server's list with Refresh, and a field for any model name.
function modelRow(p, { set, say, redraw }) {
  const value = settings?.values.model ?? '';
  const needKey = p.key === 'required' && !keySaved(p.id);
  if (!needKey && !modelLists.has(p.id)) fetchModels(p.id, redraw);
  const list = needKey ? null : modelLists.get(p.id);
  const status = (text, kind = 'dim') => h('span', { class: kind, role: 'status', text });
  const ctl = needKey ? [status(t('provider.err.noKey', { name: p.name }))]
    : list === 'loading' ? [status(t('provider.loadingModels'))]
    : !Array.isArray(list) ? [status(providerSays(p, list?.error), 'bad')]
    : list.length ? [dropdown(t('set.model'), value, list, (v) => set('model', v))] : [status(t('provider.noModels'))];
  if (!needKey) ctl.push(h('button', { text: t('provider.refresh'), ...(list === 'loading' && { disabled: '' }), on: { click: () => { fetchModels(p.id, redraw); redraw(); } } }));
  const input = h('input', { class: 'text', 'aria-label': t('provider.modelName'), placeholder: t('provider.modelName'), maxlength: '200',
    autocomplete: 'off', spellcheck: 'false', value });
  const commit = () => {
    const v = input.value.trim();
    if (!v || v === value) return;
    if (!MODEL_ID.test(v)) return say(t('provider.modelInvalid'));
    set('model', v);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });
  input.addEventListener('change', commit);
  return provRow('model', t('set.model'), t('provider.modelHelp'), ...ctl, input);
}
// The rows under the picker: the key (unless the provider takes none), the address (local and Custom), and with
// `model` the model row of a compat provider (the settings view puts that one in the place of its model setting).
const providerRows = (p, ctx, model) => [p.key !== 'none' ? keyRow(p, ctx) : null, p.local ? baseUrlRow(p, ctx) : null,
  model && p.kind === 'compat' ? modelRow(p, ctx) : null].filter(Boolean);
// `host`: where it draws (the page, or the pane of the panel); `back`: given when it sits in the panel, for the Back arrow.
function settingsView(host = root, back = null) {
  const inPanel = !!back;
  if (!inPanel) document.body.classList.add('solid');
  const notice = h('div', { class: 'notice', role: 'alert', hidden: '' });
  const search = h('input', { class: 'search', type: 'search', placeholder: t('settings.search'), 'aria-label': t('settings.search'), maxlength: '60' });
  const rows = h('div', { class: 'rows' });
  const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: '' });
  const foot = h('div', { class: 'bar foot' });
  const checks = h('section', { class: 'group checks', 'aria-label': t('settings.checkSetup'), 'aria-live': 'polite', hidden: '' });
  const checkBtn = h('button', { text: t('settings.checkSetup'), on: { click: checkSetup } });
  const tools = h('div', { class: 'bar tools' }, h('button', { text: t('history'), on: { click: () => pilot.call('open', 'history') } }), h('span', { class: 'grow' }), checkBtn);
  // In the panel the head has a Back arrow, and the Quit Pilot button that the old panel header had (as Quit in the tray menu).
  const head = inPanel ? h('div', { class: 'head' }, iconButton('back', t('panel.back'), back), h('h1', { text: t('panel.all') }), iconButton('power', t('panel.quit'), () => pilot.call('quit'))) : header(t('settings'));
  if (inPanel) host.append(head, h('div', { class: 'searchbar' }, search), tools, notice, checks, rows, foot, file);
  else host.append(h('div', { class: 'card' }, head, h('div', { class: 'searchbar' }, search), tools, notice, checks, rows, foot, file));
  const say = (text, kind = 'bad') => { notice.textContent = text; notice.className = 'notice ' + kind; notice.hidden = false; };
  const set = (key, value) => { notice.hidden = true; send({ cmd: 'set', key, value }); };
  let voiceList = null; // speech.models.list() voices, or { error }
  let advanced = false; // every row, not only the basic ones (lib.js BASIC); the window starts with the basic rows
  const progress = new Map(); // voice id -> text of its download
  const busy = new Set(); // voice ids with a sample or a removal running

  // The help shows only after a tap on the small (i).
  const info = (rowEl) => { const b = h('button', { class: 'info', type: 'button', title: t('settings.info'), 'aria-label': t('settings.info'), 'aria-expanded': 'false' }, icon('info'));
    b.addEventListener('click', () => { rowEl.classList.toggle('open'); b.setAttribute('aria-expanded', String(rowEl.classList.contains('open'))); }); return b; };
  const row = (spec, ctl) => { const el = h('div', { class: 'row', 'data-key': spec.key },
    h('div', { class: 'name' }, h('span', { text: spec.label }), h('small', { text: spec.help })), h('div', { class: 'ctl' }, ctl));
    if (spec.help) el.querySelector('.name > span').append(info(el));
    return el; };
  function field(spec, value) {
    // Text settings without a list of choices: the server address, and the token (never shown, only whether it is set).
    const input = h('input', { class: 'text', 'aria-label': spec.label, maxlength: spec.secret ? '100' : '200', autocomplete: 'off', spellcheck: 'false',
      ...(spec.secret ? { type: 'password', placeholder: t(value ? 'settings.tokenSaved' : 'settings.tokenNotSet') } : { value: String(value) }) });
    const commit = () => {
      const v = input.value.trim();
      if (spec.secret ? !v : v === value) return;
      set(spec.key, v);
      if (spec.secret) input.value = '';
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });
    input.addEventListener('change', commit);
    if (!spec.secret || !value) return input;
    return h('div', { class: 'inline' }, input, h('button', { text: t('settings.remove'), on: { click: () => set(spec.key, '') } }));
  }
  function control(spec, value, choices) {
    if (spec.key.startsWith('keys.')) return recorder(spec.key, value);
    if (Array.isArray(choices)) return dropdown(spec.label, value, choices.map((c) => choice(t, spec.key, c, document.documentElement.lang || 'en')), (v) => set(spec.key, v));
    if (spec.type === 'boolean') {
      return h('button', { class: 'toggle' + (value ? ' on' : ''), role: 'switch', 'aria-checked': String(value), 'aria-label': spec.label, on: { click: () => set(spec.key, !value) } });
    }
    if (spec.type === 'number' && choices) {
      // Counted in whole steps, as src/settings.js checks the value: 2.0 - 0.1 gives 1.9, never 1.9000000000000001.
      const { min, max, step } = choices, by = (d) => {
        const n = Math.min(Math.round(max / step), Math.max(Math.round(min / step), Math.round(value / step) + d));
        set(spec.key, step < 1 ? Number((n * step).toFixed(1)) : n * step);
      };
      return h('div', { class: 'stepper', role: 'group', 'aria-label': spec.label },
        h('button', { text: '−', 'aria-label': t('settings.less', { label: spec.label }), ...(value <= min && { disabled: '' }), on: { click: () => by(-1) } }),
        h('span', { text: step < 1 ? value.toFixed(1) : String(value), 'aria-live': 'polite' }),
        h('button', { text: '+', 'aria-label': t('settings.more', { label: spec.label }), ...(value >= max && { disabled: '' }), on: { click: () => by(1) } }));
    }
    return field(spec, value);
  }
  // provider, model and baseUrl: the provider picker and its rows when the event carries the catalog.
  const ctx = { set, say, redraw: () => draw() };
  function rowsOf(spec, value, choices) {
    const p = entry(settings.values.provider);
    if (!p || !['provider', 'model', 'baseUrl'].includes(spec.key)) return [row(spec, control(spec, value, choices))];
    if (spec.key === 'provider') return [row(spec, providerPicker(value, (v) => set('provider', v))), ...providerRows(p, ctx, false)];
    if (spec.key === 'model') return [p.kind === 'compat' ? modelRow(p, ctx) : row(spec, control(spec, value, choices))];
    return [];
  }
  function recorder(key, value) {
    const b = h('button', { class: 'keyrec' + (recording === key ? ' rec' : ''), text: recording === key ? t('settings.pressKeys') : keyLabel(value), on: { click: () => { recording = recording === key ? null : key; draw(); } } });
    if (recording === key) setTimeout(() => b.focus());
    return b;
  }

  // "Check setup": each check of the core with its fix (src/doctor.js), the ones to fix first.
  const ORDER = { fail: 0, warn: 1, ok: 2 };
  async function checkSetup() {
    checkBtn.disabled = true;
    checks.hidden = false;
    checks.replaceChildren(h('h2', { text: t('settings.checkSetup') }), h('div', { class: 'row muted', text: t('settings.checking') }));
    const r = await pilot.call('doctor');
    checkBtn.disabled = false;
    if (!Array.isArray(r)) { checks.hidden = true; return say(r?.error ?? t('settings.checkFailed')); }
    checks.replaceChildren(h('h2', { text: t('settings.checkSetup') }), ...[...r].sort((a, b) => ORDER[a.status] - ORDER[b.status]).map((c) => {
      // Fixable here: a permission that is off (the app asks for it or opens its settings page), or the macOS location.
      const ids = c.status === 'ok' ? [] : c.id === 'location' ? ['location'] : Array.isArray(c.perms) ? c.perms : [];
      return h('div', { class: 'row check ' + c.status }, h('div', { class: 'name' }, h('span', { text: c.text }), c.fix ? h('small', { text: c.fix }) : null),
        h('div', { class: 'ctl' }, ids.length ? h('button', { class: 'badge', text: t('doctor.fail'), on: { click: () => fix(ids) } })
          : h('span', { class: 'badge', text: t(`doctor.${c.status}`) })));
    }));
  }
  // Asks for each permission, opens the page of the first one, and checks again when the user comes back from it.
  async function fix(ids) {
    let opened = false;
    for (const [i, id] of ids.entries()) {
      const r = await pilot.call('fix', id, i === 0);
      if (r?.error) return say(r.error);
      opened ||= !!r?.opened;
    }
    if (opened) window.addEventListener('focus', checkSetup, { once: true });
    else checkSetup();
  }

  // The local voices: download with progress, remove, and a sample of each installed voice; with the speech engine
  // cloud also the Pilot Cloud voices (a sample only).
  let cloudIds = '';
  async function loadVoices() {
    const [list, cloud] = await Promise.all([pilot.call('models'), pilot.call('cloudVoices')]);
    voiceList = list?.error ? list : [...list.filter((m) => m.kind === 'tts'), ...(Array.isArray(cloud) ? cloud : [])];
    draw();
  }
  async function voiceCall(id, name, ...args) {
    busy.add(id); draw();
    const r = await pilot.call(name, id, ...args);
    busy.delete(id);
    if (r?.error) say(r.error);
    if (name !== 'sampleVoice') await loadVoices(); else draw();
  }
  async function download(id) {
    progress.set(id, t('settings.starting'));
    draw();
    const r = await pilot.call('ensureModel', id);
    progress.delete(id);
    if (r?.error) say(t('settings.voiceFailed', { error: r.error }));
    await loadVoices();
  }
  function voices(q) {
    if (!voiceList) return [h('div', { class: 'row muted', text: t('settings.loadingVoices') })];
    if (voiceList.error) return [h('div', { class: 'row muted', text: voiceList.error })];
    const lang = (code) => (/^[a-z]{2}$/.test(code ?? '') && t(`lang.${code}`) !== `lang.${code}` ? t(`lang.${code}`) : null);
    return voiceList.filter((v) => !q || `${v.name} ${lang(v.lang)} ${v.sex} ${v.region} ${t('settings.voices')}`.toLowerCase().includes(q)).map((v) => {
      const doing = progress.get(v.id), wait = busy.has(v.id);
      const meta = v.cloud ? 'Pilot Cloud' : [lang(v.lang), v.region, v.sex, v.quality, v.sizeMb != null && mb(v.sizeMb)].filter(Boolean).join(' · ');
      const acts = doing ? [h('span', { class: 'dim', text: doing })]
        : v.installed ? [h('button', { text: t('settings.playSample'), ...(wait && { disabled: '' }), on: { click: () => voiceCall(v.id, 'sampleVoice') } }),
          ...(v.cloud ? [] : [h('button', { text: t('settings.remove'), ...(wait && { disabled: '' }), on: { click: () => voiceCall(v.id, 'removeModel') } })])]
          : [h('button', { text: t('settings.download'), on: { click: () => download(v.id) } })];
      return h('div', { class: 'row voice', 'data-voice': v.id }, h('div', { class: 'name' }, h('span', { text: v.name }), h('small', { text: meta })), h('div', { class: 'ctl' }, ...acts));
    });
  }

  let confirmReset = false;
  function footer() {
    const exp = h('button', { text: t('settings.export'), on: { click: () => {
      // The token stays out of the file: the event carries only whether it is set.
      const { cloudToken, ...values } = settings.values;
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify({ pilotSettings: 1, values }, null, 2) + '\n'], { type: 'application/json' })), download: 'pilot-settings.json' });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } } });
    const imp = h('button', { text: t('settings.import'), on: { click: () => file.click() } });
    const rst = confirmReset
      ? [h('span', { class: 'dim', text: t('settings.resetAsk') }), h('button', { class: 'danger', text: t('settings.reset'), on: { click: () => { confirmReset = false; notice.hidden = true; send({ cmd: 'reset' }); footer(); } } }),
        h('button', { text: t('settings.cancel'), on: { click: () => { confirmReset = false; footer(); } } })]
      : [h('button', { text: t('settings.resetDefaults'), on: { click: () => { confirmReset = true; footer(); foot.querySelector('.danger').focus(); } } })];
    foot.replaceChildren(imp, exp, h('span', { class: 'grow' }), ...rst);
  }
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    if (f.size > 64 * 1024) return say(t('settings.fileTooBig'));
    notice.hidden = true;
    send({ cmd: 'import', text: await f.text() });
  });

  function draw() {
    closeList();
    rows.replaceChildren();
    if (!settings) return rows.append(h('div', { class: 'row muted', text: t('settings.loading') }));
    const { values, options, schema: raw = [], groups = [] } = settings, q = search.value.trim().toLowerCase(), all = !!q || advanced;
    // Labels and help in the UI language; the search finds the English words too.
    const schema = raw.map((s) => ({ ...setting(t, s), english: `${s.label} ${s.help}` }));
    applyLineHeight();
    tapHelp = true;
    for (const group of groups) {
      const name = t(`group.${group}`);
      const specs = schema.filter((s) => s.group === group && (all || basic(s.key)) && (!q || `${s.label} ${s.help} ${s.english} ${s.key} ${name}`.toLowerCase().includes(q)));
      const extra = group === 'Voice' && all ? voices(q) : [];
      if (!specs.length && !(q && extra.length)) continue;
      const read = (k) => (k.startsWith('keys.') ? values.keys?.[k.slice(5)] : values[k]);
      rows.append(h('section', { class: 'group', 'aria-label': name }, h('h2', { text: name }),
        ...specs.flatMap((s) => rowsOf(s, read(s.key), options[s.key])),
        ...(extra.length ? [h('h3', { text: t('settings.voices') }), ...extra] : [])));
    }
    tapHelp = false;
    if (!rows.children.length) rows.append(h('div', { class: 'row muted', text: t('settings.noMatch') }));
    if (!q) rows.append(h('button', { class: 'more', 'aria-expanded': String(advanced), text: t(advanced ? 'settings.fewer' : 'settings.advanced'),
      on: { click: () => { advanced = !advanced; draw(); } } }));
  }
  search.addEventListener('input', draw);
  // The window hides on close: the next time it shows, it starts with the basic rows again.
  document.addEventListener('visibilitychange', () => { if (document.hidden && advanced) { advanced = false; draw(); } });
  (inPanel ? host : document).addEventListener('keydown', (e) => {
    if (!recording) {
      if (e.key === 'Escape' && !e.defaultPrevented) { if (search.value) { search.value = ''; draw(); } else close(); }
      else if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); search.focus(); }
      return;
    }
    e.preventDefault();
    if (e.key === 'Escape') { recording = null; return draw(); }
    const k = hotkeyFrom(e);
    if (k) { set(recording, k); recording = null; draw(); }
  });
  listeners.push((ev) => {
    if (ev.ev === 'settings') {
      // Keep the focus on the control the user changed.
      const at = document.activeElement?.closest?.('[data-key]'), key = at?.dataset.key;
      const i = at ? [...at.querySelectorAll('button, input')].indexOf(document.activeElement) : -1;
      draw();
      if (key) rows.querySelectorAll(`[data-key="${CSS.escape(key)}"] button, [data-key="${CSS.escape(key)}"] input`)[Math.max(0, i)]?.focus();
      // The Pilot Cloud voices come from the server some time after the settings: the voice list reads them again.
      const ids = (ev.voices ?? []).filter((v) => v.cloud).map((v) => v.id).join(' ');
      if (ids !== cloudIds) { cloudIds = ids; loadVoices(); }
    } else if (ev.ev === 'error' && ev.source === 'settings') say(ev.message);
    else if (ev.ev === 'exported') say(t('settings.exported'), 'good');
    else if (ev.ev === 'models' && progress.has(ev.id)) {
      progress.set(ev.id, ev.status === 'installing' ? t('settings.installing') : `${Math.round((ev.received / ev.total) * 100)} %`);
      const text = rows.querySelector(`[data-voice="${CSS.escape(ev.id)}"] .ctl .dim`);
      if (text) text.textContent = progress.get(ev.id); else draw();
    }
  });
  footer();
  draw();
  loadVoices();
}

// ---- Popups ----
// Only the answer of a request shows: the `summary` of a `done` with ok true. Actions, the text of the agent during a
// turn and every failure stay out (the feed and `pilot tail` have them); SPEC.md "Popups". Each answer is a glass card with
// the Orb dot in the done colour, no title and no button (the window takes no mouse, so there is no Copy here). It fades in
// and rises 8 px, types in word by word (typeInto), and stays popupSeconds from the END of typing.
function popups() {
  const list = h('div', { class: 'popups' });
  root.append(list);
  const seconds = () => settings?.values.popupSeconds ?? 5;
  const scale = () => { const v = settings?.values.popupScale; if (typeof v === 'number') document.documentElement.style.setProperty('--pop-scale', String(v)); };
  function push(text, ms) {
    if (settings?.values.popups === false) return;
    const body = h('span', { class: 'ptext' });
    const card = h('div', { class: 'pop answer glass' }, h('i', { class: 'dot' }), body);
    list.append(card);
    while (list.children.length > 2) list.firstChild.remove();
    const leave = () => {
      card.classList.add('gone');
      card.timer = setTimeout(() => { card.remove(); if (!list.children.length) pilot.call('show', false); }, 300);
    };
    // The time counts from the end of typing.
    card.stop = typeInto(body, text, () => { card.timer = setTimeout(leave, ms); });
    pilot.call('show', true);
  }
  listeners.push((ev) => {
    if (ev.ev === 'settings') { applyLineHeight(); scale(); }
    else if (ev.ev === 'done' && ev.ok && ev.summary) push(ev.summary, answerMs(ev.summary, seconds()));
  });
  applyLineHeight();
  scale();
}

// ---- Agent cursor ----
function cursorView() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '-1 -1 17 25');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', 'M0 0V19L5 14.5L8.4 22.2L11.4 20.9L8.1 13.4H14.6Z');
  svg.append(p);
  const chip = h('span', { class: 'chip' });
  const el = h('div', { class: 'agent-cursor' }, svg, chip);
  root.append(el);
  const name = () => { chip.textContent = providerName(settings?.values) ?? t('agent.chip'); };
  name();
  let idle = null;
  const hide = () => { el.classList.remove('shown'); setTimeout(() => { if (!el.classList.contains('shown')) pilot.call('show', false); }, 250); };
  listeners.push((ev) => {
    if (ev.ev === 'settings') name();
    if (ev.ev !== 'cursor' || ev.desktop !== 'user') return;
    clearTimeout(idle);
    if (ev.phase === 'hide') return hide();
    pilot.call('show', true);
    el.style.transform = `translate(${ev.x - window.screenX}px, ${ev.y - window.screenY}px)`;
    el.classList.add('shown');
    el.classList.toggle('click', ev.phase === 'click');
    if (ev.phase === 'click') setTimeout(() => el.classList.remove('click'), 160);
    idle = setTimeout(hide, 6000);
  });
}

// ---- Peek ----
function peekView() {
  document.body.classList.add('solid');
  const img = h('img', { class: 'peek-img', alt: t('peek.alt') });
  const head = h('div', { class: 'head' }, h('h1', { text: t('peek.title') }), iconButton('close', t('close'), () => send({ cmd: 'peek', on: false })));
  root.append(h('div', { class: 'card' }, head, img));
  listeners.push((ev) => { if (ev.ev === 'peek') img.src = `pilot-peek://frame/${ev.seq}`; });
}

// ---- First run ----
function firstRun() {
  document.body.classList.add('solid');
  // macOS has a permissions step between the speech models and the microphone test.
  const mac = hello?.platform === 'darwin', MIC = mac ? 3 : 2;
  const bars = h('div', { class: 'steps' }, ...Array.from({ length: MIC + 1 }, () => h('span')));
  const body = h('div', { class: 'step' });
  root.append(h('div', { class: 'card' }, bars, body));
  const msg = (text, kind = '') => h('div', { class: 'msg ' + kind, text });
  const next = (label, fn) => h('div', { class: 'bar' }, h('span', { class: 'grow' }), h('button', { class: 'primary', text: label, on: { click: fn } }));
  let provider = settings?.values.provider ?? 'claude';
  const show = (n, ...kids) => { bars.querySelectorAll('span').forEach((s, i) => s.classList.toggle('done', i <= n)); body.replaceChildren(...kids); };

  const pickProvider = (v) => {
    provider = v;
    // A compat provider needs its id set before its address and model: those settings depend on it.
    if (entry(v) && settings?.values.provider !== undefined) send({ cmd: 'set', key: 'provider', value: v });
    signIn();
  };
  const choices = () => (catalog().length ? h('div', { class: 'picker' }, providerPicker(provider, pickProvider))
    : h('div', { class: 'seg' }, ...[['claude', 'Claude'], ['codex', 'ChatGPT']].map(([v, l]) =>
      h('button', { class: v === provider ? 'sel' : '', 'aria-pressed': String(v === provider), text: l, on: { click: () => pickProvider(v) } }))));
  // The open step of an OpenAI-compatible provider: it draws again on each settings event and shows settings errors.
  let step = null;
  listeners.push((ev) => {
    if (!step) return;
    if (ev.ev === 'settings') step.draw();
    else if (ev.ev === 'error' && ev.source === 'settings') step.say(ev.message);
  });
  function compatStep() {
    const p = entry(provider), out = msg('');
    const me = {
      say: (text, kind = 'bad') => { out.textContent = text; out.className = 'msg ' + kind; },
      draw: () => {
        if (step !== me) return;
        const ctx = { set: (key, value) => { out.textContent = ''; send({ cmd: 'set', key, value }); }, say: me.say, redraw: me.draw };
        show(0, h('h2', { text: t('first.signIn') }), h('p', { text: t('first.chooseProvider') }), choices(),
          h('div', { class: 'prows' }, ...providerRows(p, ctx, true)), out, next(t('first.next'), () => { step = null; models(); }));
      },
    };
    step = me;
    me.draw();
  }
  // The chosen agent's program downloads once (70 to 160 MB) before the sign-in can run.
  let fetched = null; // the provider whose program is here
  async function signIn() {
    step = null;
    if (entry(provider)?.kind === 'compat') return compatStep();
    if (fetched !== provider) return agentDownload();
    const out = msg(t('first.checking'));
    const key = h('input', { type: 'password', placeholder: t('first.keyPlaceholder'), 'aria-label': t('first.key'), autocomplete: 'off' });
    const result = (r) => {
      if (r?.error) { out.textContent = r.error; out.className = 'msg bad'; }
      else if (r?.signedIn) { out.textContent = r.account ? t('first.signedInAs', { account: r.account }) : t('first.signedIn'); out.className = 'msg good'; }
      else { out.textContent = t('first.notSignedIn'); out.className = 'msg'; }
    };
    const check = () => pilot.call('loginStatus', provider).then(result);
    const login = (method) => { out.textContent = t('first.signingIn'); out.className = 'msg'; pilot.call('login', provider, { method, apiKey: key.value.trim() }).then(result); };
    const seg = choices();
    show(0, h('h2', { text: t('first.signIn') }), h('p', { text: t(hello.loginMethods.includes('subscription') ? 'first.chooseBoth' : 'first.chooseKey') }),
      seg, ...(hello.loginMethods.includes('subscription') ? [h('button', { text: t('first.subscription'), on: { click: () => login('subscription') } })] : []),
      h('div', { class: 'compose' }, key, h('button', { text: t('first.useKey'), on: { click: () => login('apiKey') } })), out,
      next(t('first.next'), () => {
        // The provider key comes with the providers part of the core; until then the agent is Claude.
        if (settings?.values.provider !== undefined) send({ cmd: 'set', key: 'provider', value: provider });
        models();
      }));
    check();
  }

  async function agentDownload() {
    const name = providerName({ provider }), mine = provider;
    const bar = h('i'), out = msg(t('first.getting', { name })), again = h('button', { class: 'primary', text: t('first.tryAgain'), hidden: '' });
    const seg = choices();
    listeners.push((ev) => {
      if (ev.ev !== 'agent_download' || ev.provider !== mine || !body.contains(bar)) return;
      if (ev.total) bar.style.width = Math.floor((ev.received / ev.total) * 100) + '%';
      out.textContent = ev.status === 'installing' ? t('first.installingAgent', { name })
        : t('first.downloadingAgent', { name, got: Math.round(ev.received / 1e6), total: Math.round(ev.total / 1e6) });
    });
    const run = async () => {
      again.hidden = true;
      out.className = 'msg';
      const r = await pilot.call('ensureAgent', mine);
      if (provider !== mine || !body.contains(bar)) return;
      if (r?.error) { out.textContent = r.error; out.className = 'msg bad'; again.hidden = false; return; }
      fetched = mine;
      signIn();
    };
    again.addEventListener('click', run);
    show(0, h('h2', { text: t('first.signIn') }), h('p', { text: t('first.chooseDownload') }), seg,
      h('div', { class: 'meter', role: 'progressbar', 'aria-label': t('first.download') }, bar), out,
      h('div', { class: 'bar' }, h('span', { class: 'grow' }), again));
    run();
  }

  // One download for what `auto` needs (voice detection, voices, the speech model that fits this computer).
  async function models() {
    const list = await pilot.call('models');
    if (list?.error) return show(1, h('h2', { text: t('first.speechModels') }), msg(list.error, 'bad'), next(t('first.next'), permissions));
    const missing = list.filter((m) => !m.installed), mb = missing.reduce((n, m) => n + m.sizeMb, 0);
    const out = msg(missing.length ? t('first.downloadSize', { mb }) : t('first.modelsReady'), missing.length ? '' : 'good');
    const bar = h('i'), get = h('button', { class: 'primary', text: t('first.download') }), skip = h('button', { text: t('first.later') });
    const files = new Map(); // id -> [received, total] of this download
    const run = async () => {
      get.disabled = true;
      out.textContent = t('first.downloading'); out.className = 'msg';
      const r = await pilot.call('ensureModel', 'auto');
      get.disabled = false;
      if (r?.error) { out.textContent = t('first.downloadStopped', { error: r.error }); out.className = 'msg bad'; get.textContent = t('first.tryAgain'); return; }
      bar.style.width = '100%';
      out.textContent = t('first.modelsReady'); out.className = 'msg good';
      permissions();
    };
    get.addEventListener('click', run);
    skip.addEventListener('click', permissions);
    listeners.push((ev) => {
      if (ev.ev !== 'models' || !body.contains(bar)) return;
      files.set(ev.id, [ev.received, ev.total]);
      let got = 0, all = 0;
      for (const [r, t] of files.values()) { got += r; all += t; }
      bar.style.width = Math.floor((got / all) * 100) + '%';
      out.textContent = ev.status === 'installing' ? t('first.installingModel', { id: ev.id }) : t('first.downloadingMb', { got: Math.round(got / 1e6), total: Math.round(all / 1e6) });
    });
    show(1, h('h2', { text: t('first.speechModels') }), h('p', { text: t('first.modelsIntro') }),
      h('div', { class: 'meter', role: 'progressbar', 'aria-label': t('first.download') }, bar), out,
      missing.length ? h('div', { class: 'bar' }, h('span', { class: 'grow' }), skip, get) : next(t('first.next'), permissions));
  }

  // Each privacy permission that is off, with one Allow button: the system asks first (so Pilot is in its list), and
  // for a permission that only System Settings turns on, the button opens that page. The rows follow the system live.
  async function permissions() {
    const list = await pilot.call('permissions');
    if (!Array.isArray(list) || list.every((p) => p.granted)) return micTest();
    const ORDER = ['microphone', 'accessibility', 'screen'], rows = h('div', { class: 'perms' }), out = msg('');
    const sorted = (all) => [...all].sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
    const draw = (all) => {
      const first = all.findIndex((p) => !p.granted);
      rows.replaceChildren(...all.map((p, i) => h('div', { class: 'row' }, h('div', { class: 'name' },
        h('span', { text: `${i + 1}. ${t(`perm.${p.id}`)}` }), h('small', { text: t(`perm.${p.id}.why`) })),
      h('div', { class: 'ctl' }, p.granted ? h('span', { class: 'badge good', text: t('perm.allowed') })
        : h('button', { class: i === first ? 'primary' : '', text: t('perm.allow'), on: { click: () => allow(p) } })))));
      if (first < 0) { out.textContent = t('perm.allDone'); out.className = 'msg good'; }
    };
    async function allow(p) {
      const r = await pilot.call('fix', p.id, true);
      if (r?.error) { out.textContent = r.error; out.className = 'msg bad'; return; }
      if (r?.opened) { out.textContent = t(p.id === 'screen' ? 'perm.screenHint' : 'perm.turnOnHint'); out.className = 'msg'; }
      refresh();
    }
    async function refresh() {
      if (!rows.isConnected) return clearInterval(timer);
      const now = await pilot.call('permissions');
      if (Array.isArray(now)) draw(sorted(now));
    }
    draw(sorted(list));
    show(2, h('h2', { text: t('first.permissions') }), h('p', { text: t('first.permissionsIntro') }), rows, out, next(t('first.next'), micTest));
    const timer = setInterval(refresh, 1500);
  }

  async function micTest() {
    const bar = h('i'), out = msg(t('first.saySomething'));
    const talk = settings?.values.keys?.talk;
    show(MIC, h('h2', { text: t('first.microphone') }), h('p', { text: talk ? t('first.pressAnywhere', { key: keyLabel(talk) }) : t('first.clickPill') }),
      h('div', { class: 'meter' }, bar), out, next(t('first.finish'), () => pilot.call('firstRunDone')));
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext(), an = ctx.createAnalyser(), buf = new Float32Array(an.fftSize);
      ctx.createMediaStreamSource(stream).connect(an);
      const tick = () => {
        if (!bar.isConnected) { stream.getTracks().forEach((t) => t.stop()); ctx.close(); return; }
        an.getFloatTimeDomainData(buf);
        bar.style.width = Math.min(100, Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length) * 400) + '%';
        requestAnimationFrame(tick);
      };
      tick();
    } catch (e) {
      out.textContent = t('first.micBlocked', { error: e.message });
      out.className = 'msg bad';
    }
  }
  signIn();
}

const VIEWS = { pill, panel, settings: settingsView, popups, cursor: cursorView, peek: peekView, firstrun: firstRun };
function deliver(ev) {
  if (ev.ev === 'state') state = ev;
  else if (ev.ev === 'settings') {
    // A new UI language: the page loads again, and its hello brings the strings of that language.
    if (hello?.i18n && (ev.values?.uiLanguage ?? 'auto') !== hello.i18n.setting) return location.reload();
    settings = ev;
    // The keys of the event are the core's truth; a save or removal of this window counts only until then.
    if (ev.keys) keyNow.clear();
  }
  for (const fn of listeners) fn(ev);
}
pilot.onEvent(deliver);
hello = await pilot.call('hello');
if (hello.i18n && typeof hello.i18n.strings === 'object') {
  t = translator(hello.i18n.strings);
  document.documentElement.lang = hello.i18n.lang;
  document.documentElement.dir = hello.i18n.dir === 'rtl' ? 'rtl' : 'ltr';
}
// The pill's hello can come before the core runs: the events that came first stay.
state = hello.state ?? state;
settings = hello.settings ?? settings;
VIEWS[view]?.();
// A window that opened on an event (popups, cursor) gets the events from before its page loaded.
for (const ev of hello.replay) deliver(ev);
