// The History window (?view=history): search the past requests and answers, delete a turn, a day or everything, turn
// memory on or off, forget what memory learned, and keep one note per app. It talks to the core with the control
// commands of SPEC.md (history, history_clear, memory_list, memory_forget, memory_clear, notes_list, notes_set,
// notes_delete); the core checks every field again. Text goes in by textContent only.
import { translator } from './i18n.js';

const pilot = window.pilot;
const PAGE = 50, APP_MAX = 100, NOTE_MAX = 1000;
// The UI language: the strings come in hello (app/main.js), like the other views.
let t = translator({}), locale = [];

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((x) => x != null));
  return el;
}
const when = (at) => new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
const dayLabel = (day) => new Date(`${day}T12:00:00`).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

// A button that asks once more before it acts: the first click shows "Yes" and "Cancel" in its place.
function confirmButton(label, question, act, { danger = true } = {}) {
  const wrap = h('span', { class: 'confirm' });
  const ask = () => {
    const yes = h('button', { class: 'danger', text: t('hist.yesDelete'), on: { click: () => { act(); idle(); } } });
    wrap.replaceChildren(h('span', { class: 'dim', text: question }), yes, h('button', { text: t('settings.cancel'), on: { click: idle } }));
    yes.focus();
  };
  const idle = () => wrap.replaceChildren(h('button', { class: danger ? 'quiet' : '', text: label, on: { click: ask } }));
  idle();
  return wrap;
}

async function historyView() {
  const hello = await pilot.call('hello');
  t = translator(hello?.i18n?.strings ?? {});
  locale = hello?.i18n?.lang ? [hello.i18n.lang] : [];
  document.head.append(h('link', { rel: 'stylesheet', href: 'history.css' }));
  document.body.classList.add('solid');
  const root = document.getElementById('root');
  const notice = h('div', { class: 'notice', role: 'alert', hidden: true });
  const tabs = h('div', { class: 'seg tabs', role: 'tablist', 'aria-label': t('hist.sections') });
  const body = h('div', { class: 'rows hist' });
  root.append(h('div', { class: 'card' },
    h('div', { class: 'head' }, h('h1', { text: t('hist.title') }),
      h('button', { title: t('close'), 'aria-label': t('close'), text: '✕', on: { click: () => pilot.call('close') } })),
    tabs, notice, body));
  const say = (text, kind = 'bad') => { notice.textContent = text; notice.className = 'notice ' + kind; notice.hidden = false; };
  const send = (msg) => { notice.hidden = true; pilot.send(msg); };

  let tab = 'history', settings = null;
  // History: the items shown, whether more wait, and the search.
  let items = null, more = false, query = '', loading = false;
  let memory = null, notes = null, editing = null;

  const TABS = [['history', t('history')], ['memory', t('hist.memory')], ['notes', t('hist.notes')]];
  function drawTabs() {
    tabs.replaceChildren(...TABS.map(([v, label]) => h('button', { role: 'tab', 'aria-selected': String(v === tab), class: v === tab ? 'sel' : '',
      text: label, on: { click: () => { tab = v; load(); draw(); } } })));
  }
  function load(older = false) {
    if (tab === 'history') {
      loading = true;
      send({ cmd: 'history', limit: PAGE, ...(query && { query }), ...(older && items?.length && { before: items.at(-1).at }) });
      if (!older) items = null;
    } else if (tab === 'memory') send({ cmd: 'memory_list' });
    else send({ cmd: 'notes_list' });
  }

  // ---- History ----
  const search = h('input', { class: 'search', type: 'search', placeholder: t('hist.search'), 'aria-label': t('hist.searchLabel'), maxlength: '200' });
  let typing = null;
  search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { query = search.value.trim(); load(); }, 200); });
  function historyRows() {
    const out = [h('div', { class: 'searchbar' }, search)];
    if (settings?.values.historyDays === 0) out.push(h('div', { class: 'row muted', text: t('hist.off') }));
    if (!items) return [...out, h('div', { class: 'row muted', text: t('hist.loading') })];
    if (!items.length) return [...out, h('div', { class: 'row muted', text: query ? t('hist.noMatch') : t('hist.empty') })];
    let day = null;
    for (const it of items) {
      const d = it.id.slice(0, 10);
      if (d !== day) {
        day = d;
        out.push(h('div', { class: 'dayhead' }, h('h2', { text: dayLabel(d) }),
          confirmButton(t('hist.deleteDay'), t('hist.deleteDayAsk'), () => send({ cmd: 'history_clear', scope: 'day', id: d }))));
      }
      out.push(h('div', { class: 'row turn' + (it.ok ? '' : ' failed') },
        h('div', { class: 'name' },
          h('span', { class: 'req', text: it.request || t('hist.noWords') }),
          h('small', { text: `${when(it.at)}${it.ok ? '' : ' · ' + t(it.stopped ? 'hist.stopped' : 'hist.notFinished')}${it.summary ? ' · ' + it.summary : ''}` })),
        h('div', { class: 'ctl' }, confirmButton(t('hist.delete'), t('hist.deleteAsk'), () => send({ cmd: 'history_clear', scope: 'turn', id: it.id })))));
    }
    if (more) out.push(h('div', { class: 'bar' }, h('span', { class: 'grow' }), h('button', { text: loading ? t('hist.loadingShort') : t('hist.older'), disabled: loading, on: { click: () => load(true) } }), h('span', { class: 'grow' })));
    out.push(h('div', { class: 'bar foot' }, h('span', { class: 'grow' }), confirmButton(t('hist.deleteAll'), t('hist.deleteAllAsk'), () => send({ cmd: 'history_clear', scope: 'all' }))));
    return out;
  }

  // ---- Memory ----
  function memoryRows() {
    const on = settings?.values.memory !== false, days = settings?.values.historyDays;
    const out = [
      h('div', { class: 'row' }, h('div', { class: 'name' }, h('span', { text: t('set.memory') }),
        h('small', { text: t('set.memory.help') })),
      h('div', { class: 'ctl' }, h('button', { class: 'toggle' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(on), 'aria-label': t('set.memory'),
        disabled: !settings, on: { click: () => send({ cmd: 'set', key: 'memory', value: !on }) } }))),
    ];
    if (typeof days === 'number') {
      const step = (d) => send({ cmd: 'set', key: 'historyDays', value: Math.min(365, Math.max(0, days + d)) });
      out.push(h('div', { class: 'row' }, h('div', { class: 'name' }, h('span', { text: t('set.historyDays') }),
        h('small', { text: t('set.historyDays.help') })),
      h('div', { class: 'ctl stepper', role: 'group', 'aria-label': t('set.historyDays') },
        h('button', { text: '−', 'aria-label': t('hist.fewerDays'), disabled: days <= 0, on: { click: () => step(-1) } }),
        h('span', { text: String(days), 'aria-live': 'polite' }),
        h('button', { text: '+', 'aria-label': t('hist.moreDays'), disabled: days >= 365, on: { click: () => step(1) } }))));
    }
    if (!memory) return [...out, h('div', { class: 'row muted', text: t('hist.loadingMemory') })];
    out.push(h('h2', { class: 'sub', text: t('hist.tasks') }));
    if (!memory.routes.length) out.push(h('div', { class: 'row muted', text: t('hist.noTasks') }));
    for (const r of memory.routes) {
      out.push(h('div', { class: 'row' }, h('div', { class: 'name' }, h('span', { text: r.request }),
        h('small', { text: t('hist.taskInfo', { steps: r.steps, used: r.used }) + (r.summary ? ' · ' + r.summary : '') })),
      h('div', { class: 'ctl' }, confirmButton(t('hist.forget'), t('hist.forgetAsk'), () => send({ cmd: 'memory_forget', id: r.id })))));
    }
    out.push(h('h2', { class: 'sub', text: t('hist.errors') }));
    if (!memory.lessons.length) out.push(h('div', { class: 'row muted', text: t('hist.noErrors') }));
    for (const l of memory.lessons) {
      out.push(h('div', { class: 'row' }, h('div', { class: 'name' }, h('span', { text: l.target ? t('hist.lessonOn', { tool: l.tool, target: l.target, n: l.n }) : t('hist.lesson', { tool: l.tool, n: l.n }) }),
        h('small', { text: l.error })),
      h('div', { class: 'ctl' }, confirmButton(t('hist.forget'), t('hist.forgetAsk'), () => send({ cmd: 'memory_forget', id: l.id })))));
    }
    if (memory.routes.length || memory.lessons.length) {
      out.push(h('div', { class: 'bar foot' }, h('span', { class: 'grow' }), confirmButton(t('hist.forgetAll'), t('hist.forgetAllAsk'), () => send({ cmd: 'memory_clear' }))));
    }
    return out;
  }

  // ---- App notes ----
  function notesRows() {
    const app = h('input', { class: 'text', placeholder: t('hist.appPlaceholder'), 'aria-label': t('hist.appName'), maxlength: String(APP_MAX), autocomplete: 'off', spellcheck: 'false', value: editing?.app ?? '' });
    const text = h('textarea', { class: 'text', rows: '4', placeholder: t('hist.notePlaceholder'), 'aria-label': t('hist.note'), maxlength: String(NOTE_MAX) });
    text.value = editing?.text ?? '';
    const save = () => {
      const a = app.value.trim(), note = text.value.trim();
      if (!a || !note) return say(t('hist.needBoth'));
      editing = null;
      send({ cmd: 'notes_set', app: a, text: note });
    };
    const out = [h('p', { class: 'hint', text: t('hist.notesHint') }),
      h('div', { class: 'noteform' }, app, text, h('div', { class: 'bar' }, h('span', { class: 'grow' }),
        editing ? h('button', { text: t('settings.cancel'), on: { click: () => { editing = null; draw(); } } }) : null,
        h('button', { class: 'primary', text: t('hist.saveNote'), on: { click: save } })))];
    if (!notes) return [...out, h('div', { class: 'row muted', text: t('hist.loadingNotes') })];
    if (!notes.length) out.push(h('div', { class: 'row muted', text: t('hist.noNotes') }));
    for (const n of notes) {
      out.push(h('div', { class: 'row note' }, h('div', { class: 'name' }, h('span', { text: n.app }), h('small', { class: 'pre', text: n.text })),
        h('div', { class: 'ctl' }, h('button', { text: t('hist.edit'), on: { click: () => { editing = n; draw(); body.querySelector('textarea')?.focus(); } } }),
          confirmButton(t('hist.delete'), t('hist.deleteAsk'), () => send({ cmd: 'notes_delete', app: n.app })))));
    }
    return out;
  }

  function draw() {
    drawTabs();
    const keepFocus = document.activeElement === search;
    body.replaceChildren(...(tab === 'history' ? historyRows() : tab === 'memory' ? memoryRows() : notesRows()));
    if (keepFocus) search.focus();
  }

  pilot.onEvent((ev) => {
    if (ev.ev === 'history') {
      if (ev.query !== query) return;
      loading = false;
      // A page with "before" adds older items; a new search replaces them.
      items = items && items.length && ev.items.length && ev.items[0].at < items.at(-1).at ? [...items, ...ev.items] : ev.items;
      more = ev.more;
    } else if (ev.ev === 'history_cleared') {
      say(ev.removed === 1 ? t('hist.deletedOne') : t('hist.deletedMany', { n: ev.removed }), 'good');
      if (tab === 'history') return load();
      return;
    } else if (ev.ev === 'memory') memory = ev;
    else if (ev.ev === 'notes') notes = ev.notes;
    else if (ev.ev === 'settings') settings = ev;
    else if (ev.ev === 'error' && ['memory', 'ipc', 'settings'].includes(ev.source)) return say(ev.message);
    else return;
    draw();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && e.target.tagName !== 'TEXTAREA') pilot.call('close'); });
  settings ??= hello?.settings ?? null;
  draw();
  load();
}

if (new URLSearchParams(location.search).get('view') === 'history') historyView();
