// Pilot elements, macOS: list and act on the UI elements of the front window through Accessibility (System Events).
// Run by src/elements.js as: osascript -l JavaScript elements-ax.js <op> <json args>. Returns one JSON string.
// Ops: probe | list {exclude, max} | act {exclude, path, role, name, action, text}.
// Password fields (subrole AXSecureTextField): listed, their value is never read.
const MAX_NODES = 1500;
const TEXT_CAP = 400;
const VALUE_ROLES = ['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField', 'AXSlider', 'AXCheckBox', 'AXRadioButton',
  'AXPopUpButton', 'AXValueIndicator', 'AXIncrementor', 'AXProgressIndicator', 'AXStaticText'];

const cap = (s) => (typeof s === 'string' ? s.slice(0, TEXT_CAP) : s === null || s === undefined ? '' : String(s).slice(0, TEXT_CAP));
const secure = (role, subrole) => subrole === 'AXSecureTextField' || role === 'AXSecureTextField';

// One attribute of every child in one Apple event; per child when one of them lacks it.
function each(kids, n, attr) {
  try {
    const v = kids[attr]();
    if (Array.isArray(v) && v.length === n) return v;
  } catch (e) { /* per child below */ }
  const out = [];
  for (let i = 0; i < n; i++) { try { out.push(kids[i][attr]()); } catch (e) { out.push(null); } }
  return out;
}

function front(a) {
  const se = Application('System Events');
  const proc = se.processes.whose({ frontmost: true })[0];
  let pid;
  try { pid = proc.unixId(); } catch (e) { return { error: { ok: false, code: 'nowin', error: 'No app is in front.' } }; }
  if (pid === a.exclude) return { error: { ok: false, code: 'nowin', error: 'Pilot is in front. Focus the app first.' } };
  let win;
  try { win = proc.windows[0]; win.role(); } catch (e) { return { error: { ok: false, code: 'nowin', error: 'The focused app shows no accessible window.' } }; }
  return { proc, win };
}

function walk(win, limit) {
  const els = [];
  let seen = 0, truncated = false;
  const stack = [[win, '']];
  while (stack.length) {
    const [node, path] = stack.pop();
    const kids = node.uiElements;
    let n = 0;
    try { n = kids.length; } catch (e) { continue; }
    if (!n) continue;
    const role = each(kids, n, 'role'), sub = each(kids, n, 'subrole'), name = each(kids, n, 'name'), desc = each(kids, n, 'description');
    const pos = each(kids, n, 'position'), size = each(kids, n, 'size'), en = each(kids, n, 'enabled'), foc = each(kids, n, 'focused');
    const next = [];
    for (let i = 0; i < n && i < 500; i++) {
      if (++seen > MAX_NODES || els.length >= limit) { truncated = true; break; }
      const p = path ? `${path}.${i}` : String(i);
      const el = { path: p, role: cap(role[i]), name: cap(name[i] || desc[i]), enabled: en[i] !== false, focused: foc[i] === true };
      if (Array.isArray(pos[i]) && Array.isArray(size[i])) [el.x, el.y, el.w, el.h] = [...pos[i], ...size[i]].map(Math.round);
      if (!el.w || !el.h) continue;
      if (secure(role[i], sub[i])) el.password = true;
      else if (VALUE_ROLES.includes(role[i])) {
        try { const v = kids[i].value(); if (v !== null && v !== undefined && cap(v) !== el.name) el.value = cap(v); } catch (e) { /* no value */ }
      }
      els.push(el);
      if (!el.password) next.push([kids[i], p]);
    }
    if (truncated) break;
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
  }
  return { els, truncated };
}

function resolve(win, path) {
  let el = win;
  for (const part of path.split('.')) {
    if (!/^\d+$/.test(part)) return null;
    el = el.uiElements[Number(part)];
  }
  try { el.role(); return el; } catch (e) { return null; }
}

function act(el, action, text) {
  if (action === 'press') {
    try { el.actions.byName('AXPress').perform(); return null; } catch (e) { return 'This element has no press action.'; }
  }
  if (action === 'focus') {
    try { el.focused = true; return null; } catch (e) { return 'The app refused the focus.'; }
  }
  if (action === 'set_text') {
    try { el.value = text; return null; } catch (e) { return 'This element does not take text.'; }
  }
  return 'Unknown action.';
}

function main(op, a) {
  if (op === 'probe') {
    ObjC.import('ApplicationServices');
    return $.AXIsProcessTrusted() ? { ok: true } : { ok: false, code: 'access', error: 'No Accessibility permission.' };
  }
  const f = front(a);
  if (f.error) return f.error;
  if (op === 'list') {
    const limit = Number.isInteger(a.max) && a.max > 0 && a.max <= 1000 ? a.max : 400;
    const { els, truncated } = walk(f.win, limit);
    return { ok: true, app: cap(f.proc.name()), title: cap(f.win.name()), elements: els, truncated };
  }
  if (op === 'act') {
    const el = resolve(f.win, String(a.path || ''));
    if (!el || cap(el.role()) !== a.role || cap(el.name() || el.description()) !== a.name) {
      return { ok: false, code: 'stale', error: 'The element changed. List the elements again.' };
    }
    const err = act(el, a.action, typeof a.text === 'string' ? a.text : '');
    return err ? { ok: false, code: 'refused', error: err } : { ok: true };
  }
  return { ok: false, code: 'bad', error: 'Unknown op.' };
}

// osascript calls run with the command line arguments.
function run(argv) {
  try {
    return JSON.stringify(main(argv[0] || '', argv[1] ? JSON.parse(argv[1]) : {}));
  } catch (e) {
    return JSON.stringify({ ok: false, code: 'failed', error: String((e && e.message) || e).slice(0, 200) });
  }
}
