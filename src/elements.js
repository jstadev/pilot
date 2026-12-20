// Elements: the UI elements of the focused window (role, name, value, bounds, enabled, focused) on Linux, Windows and
// macOS, and actions on one element (press, focus, set text) without pixel guesses or the pointer.
// Linux: AT-SPI through python3 with PyGObject. Windows: UI Automation through PowerShell. macOS: Accessibility through
// osascript (JavaScript). Each OS runs one fixed script from src/platform/scripts by execFile; its arguments are data.
// Password fields are listed, their value never: the scripts do not read it and parseList drops it again.
// Logic ported from freefall (MIT): src/freefall/elements.py (text cleanup, numbered table, actionable first, stale
// check before an action), app/Sources/FreefallClient/AX.swift and Elements.swift (roles, secure fields).
import { fileURLToPath } from 'node:url';
import { run } from './desk.js';

const SCRIPTS = fileURLToPath(new URL('./platform/scripts/', import.meta.url));
export const MAX_ELEMENTS = 150;
const MAX_WIRE = 1000;
const MAX_TEXT = 200;
const LINE_TEXT = 60;
export const ACTIONS = ['press', 'focus', 'set_text'];
// Linux: the system python first. A python of a version manager (mise, pyenv) usually has no PyGObject.
const PYTHONS = ['/usr/bin/python3', 'python3'];

// Role names of the three APIs -> one vocabulary for the agent.
const ROLE_ALIAS = {
  'push button': 'button', 'toggle button': 'toggle button', 'radio button': 'radio button', 'check box': 'check box',
  'password text': 'text field', entry: 'text field', edit: 'text field', 'text field': 'text field', 'search field': 'text field',
  'secure text field': 'text field', 'text area': 'text area', 'static text': 'label', text: 'text', 'menu item': 'menu item',
  'check menu item': 'menu item', 'radio menu item': 'menu item', 'menu bar item': 'menu item', 'combo box': 'combo box',
  'pop up button': 'combo box', 'page tab': 'tab', 'tab item': 'tab', hyperlink: 'link', link: 'link', 'list item': 'list item',
  'tree item': 'tree item', 'data item': 'cell', 'table cell': 'cell', 'spin button': 'spin button', slider: 'slider',
  'disclosure triangle': 'button', 'split button': 'button', 'menu button': 'button',
};
// A table older than this does not guide a pixel click (the window may have changed).
const FRESH_MS = 8000;
// macOS gives no action names: these roles take a press.
const PRESS_ROLES = new Set(['button', 'toggle button', 'radio button', 'check box', 'menu item', 'tab', 'link', 'combo box']);
const FOCUS_ROLES = new Set(['text field', 'text area']);
const ACTIONABLE = new Set(['button', 'toggle button', 'radio button', 'check box', 'text field', 'text area', 'menu item',
  'combo box', 'tab', 'link', 'list item', 'tree item', 'cell', 'spin button', 'slider']);

// "AXPopUpButton", "ControlType.Edit", "push button" -> "combo box", "text field", "button".
export function normRole(role) {
  const r = String(role ?? '').replace(/^AX/, '').replace(/^ControlType\./, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return ROLE_ALIAS[r] ?? r;
}

// One line of printable text, capped; null when empty. Format characters (zero-width space, joiners, direction marks)
// go without a space, so "Se\u200bnd" reads as Send; other control characters become a space.
export function cleanText(v, cap = MAX_TEXT) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').split(/\s+/).filter(Boolean).join(' ');
  return s.slice(0, cap) || null;
}

const int = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const isPassword = (e) => e.password === true || /password|secure/i.test(String(e.role ?? ''));

// The JSON of a script -> { app, title, elements, truncated }. origin: the window position to add (Linux gives
// window coordinates). Throws the script's error. Keeps elements with a name, a value or an action; actionable and
// enabled ones first; numbers them from 1.
export function parseList(stdout, { origin = null, max = MAX_ELEMENTS, os } = {}) {
  let data;
  try { data = JSON.parse(String(stdout).trim()); } catch { throw new Error('The element reader gave no readable answer.'); }
  if (!data || typeof data !== 'object') throw new Error('The element reader gave no readable answer.');
  if (data.ok !== true) throw scriptError(data, os);
  if (!Array.isArray(data.elements) || data.elements.length > MAX_WIRE) throw new Error('The element list is not valid.');
  const out = [];
  for (const e of data.elements) {
    if (!e || typeof e !== 'object' || typeof e.path !== 'string' || !/^\d+(?:\.\d+){0,80}$/.test(e.path)) continue;
    let role = normRole(e.role);
    if (!role) continue;
    // GTK 3 reports its entries as "text"; an editable one is a field the agent can fill.
    if (role === 'text' && e.editable === true) role = 'text field';
    const password = isPassword(e);
    const el = { path: e.path, rawRole: String(e.role).slice(0, 200), rawName: typeof e.name === 'string' ? e.name : '',
      role, name: cleanText(e.name) ?? '', enabled: e.enabled !== false, focused: e.focused === true };
    if (password) el.password = true;
    else {
      const v = cleanText(e.value);
      if (v !== null && v !== el.name) el.value = v;
    }
    const [x, y, w, h] = [int(e.x), int(e.y), int(e.w), int(e.h)];
    el.bounds = x !== null && y !== null && w > 0 && h > 0 ? { x: x + (origin?.x ?? 0), y: y + (origin?.y ?? 0), w, h } : null;
    const actions = Array.isArray(e.actions) ? e.actions.filter((a) => typeof a === 'string') : [];
    el.actions = actions.slice(0, 8).map((a) => a.slice(0, 40));
    el.actionable = ACTIONABLE.has(role) || e.editable === true || actions.length > 0;
    if (!el.actionable && !el.name && el.value === undefined) continue;
    out.push(el);
  }
  const first = out.filter((e) => e.actionable && e.enabled);
  const rest = out.filter((e) => !(e.actionable && e.enabled));
  const elements = [...first, ...rest].slice(0, max).map((e, i) => ({ n: i + 1, ...e }));
  return { app: cleanText(data.app) ?? '', title: cleanText(data.title) ?? '', elements,
    truncated: data.truncated === true || out.length > max };
}

const HINTS = {
  missing: { linux: 'Install python-gobject (Arch) or python3-gi (Debian, Ubuntu) and at-spi2-core.' },
  nobus: { linux: 'Install at-spi2-core and log in again.' },
  access: { darwin: 'To give it: open System Settings, then Privacy & Security, then Accessibility, and turn on Pilot.' },
};

function scriptError(data, os) {
  const msg = cleanText(data?.error, 300) ?? 'The element reader failed.';
  const hint = HINTS[data?.code]?.[os];
  const e = new Error(hint ? `${msg} ${hint}` : msg);
  e.code = typeof data?.code === 'string' ? data.code : 'failed';
  return e;
}

// The program and arguments that run one script op. args is JSON data; Windows gets it as base64 so no quote or
// space in the text reaches the PowerShell parser.
export function scriptArgv(os, op, args, { python = PYTHONS[0], dir = SCRIPTS } = {}) {
  if (!['probe', 'list', 'act'].includes(op)) throw new Error(`Bad op: ${op}`);
  const json = JSON.stringify(args ?? {});
  if (os === 'linux') return [python, ['-I', `${dir}elements-atspi.py`, op, json]];
  if (os === 'win32') {
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${dir}elements-uia.ps1`,
      op, Buffer.from(json, 'utf8').toString('base64')]];
  }
  if (os === 'darwin') return ['osascript', ['-l', 'JavaScript', `${dir}elements-ax.js`, op, json]];
  throw new Error(`Elements are not available on ${os}.`);
}

// Compact lines for the model: #3 button "Save" @812,440 (the centre in screen pixels).
export function formatTable(t) {
  const q = (s) => JSON.stringify(s.length > LINE_TEXT ? s.slice(0, LINE_TEXT) + '…' : s);
  const lines = t.elements.map((e) => {
    let l = `#${e.n} ${e.role}`;
    if (e.name) l += ' ' + q(e.name);
    if (e.value !== undefined) l += ' = ' + q(e.value);
    if (e.password) l += ' (password)';
    if (!e.enabled) l += ' (disabled)';
    if (e.focused) l += ' (focused)';
    if (e.bounds) l += ` @${e.bounds.x + Math.round(e.bounds.w / 2)},${e.bounds.y + Math.round(e.bounds.h / 2)}`;
    return l;
  });
  const head = `${t.app ? `App ${q(t.app)}, w` : 'W'}indow ${q(t.title)}: ${t.elements.length} element${t.elements.length === 1 ? '' : 's'}${t.truncated ? ' (more not shown)' : ''}.`;
  return [head, ...lines].join('\n');
}

// Elements of one desk (the platform object of src/platform). exec runs a program without a shell (tests pass a fake).
export class Elements {
  constructor({ desk, os = desk?.os ?? process.platform, exec = run, env = process.env, pid = process.pid } = {}) {
    this.desk = desk;
    this.os = os;
    this.exec = exec;
    this.pid = pid;
    // The child gets no secret of Pilot's env: only what it needs to find the session bus and the locale.
    this.env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SystemRoot', 'TEMP', 'TMP']
      .filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]]));
    this.python = null;           // Linux: the python that has AT-SPI, found once
    this.tables = {};             // desktop -> the last table, for actions by number
  }

  async script(op, args, timeout) {
    if (this.os === 'linux' && !this.python) this.python = await this.findPython();
    const [cmd, argv] = scriptArgv(this.os, op, args, { python: this.python ?? undefined });
    let out;
    try {
      out = await this.exec(cmd, argv, { env: this.env, timeout });
    } catch (e) {
      throw new Error(`The element reader did not run: ${cleanText(e.message, 200)}`);
    }
    return out;
  }

  // The first python that can import AT-SPI. Throws the install hint when none can.
  async findPython() {
    let last = null;
    for (const python of PYTHONS) {
      const [cmd, argv] = scriptArgv('linux', 'probe', {}, { python });
      try {
        const data = JSON.parse(String(await this.exec(cmd, argv, { env: this.env, timeout: 10000 })));
        if (data.ok) return python;
        last = data;
        if (data.code !== 'missing') break;
      } catch {
        last ??= { code: 'missing', error: 'python3 is not installed.' };
      }
    }
    throw scriptError(last, 'linux');
  }

  // The window to read. Linux: the pid of the focused window on that desktop and its position (AT-SPI on Wayland has
  // window coordinates only). Windows: its handle. macOS: the front app, not Pilot itself.
  async target(desktop) {
    this.desk.check(desktop);
    if (this.os === 'win32') {
      // The window that Pilot last clicked or focused works even when the user moved on to another one.
      const hwnd = Number.isSafeInteger(this.desk.target) ? this.desk.target : await this.desk.active?.();
      return { args: Number.isSafeInteger(hwnd) && hwnd > 0 ? { hwnd } : {}, origin: null };
    }
    if (this.os === 'darwin') return { args: { exclude: this.pid }, origin: null };
    if (desktop === 'own') {
      const tree = JSON.parse(await this.desk.exec('swaymsg', ['-s', this.desk.own.SWAYSOCK, '-r', '-t', 'get_tree'], { env: this.desk.env('own') }));
      const stack = [tree];
      while (stack.length) {
        const n = stack.pop();
        if (n.focused && Number.isInteger(n.pid)) {
          return { args: { pid: n.pid }, origin: { x: n.rect.x + (n.window_rect?.x ?? 0), y: n.rect.y + (n.window_rect?.y ?? 0) } };
        }
        stack.push(...(n.nodes ?? []), ...(n.floating_nodes ?? []));
      }
      throw new Error('No window has the focus on that desktop.');
    }
    // The window that Pilot last clicked or focused (the user may work in another one); else the focused one.
    let w = null;
    if (this.desk.target) {
      try { w = JSON.parse(await this.desk.hypr('clients', '-j')).find((c) => c.address === this.desk.target) ?? null; } catch { w = null; }
    }
    w ??= JSON.parse(await this.desk.hypr('activewindow', '-j'));
    if (!Number.isInteger(w?.pid) || !Array.isArray(w.at)) throw new Error('No window has the focus on your screen.');
    return { args: { pid: w.pid }, origin: { x: w.at[0], y: w.at[1] } };
  }

  // The elements of the focused window. Keeps the table for act(); role and name filter the result (not the table).
  async list(desktop, { role, name, max = MAX_ELEMENTS } = {}) {
    const { args, origin } = await this.target(desktop);
    const t0 = performance.now();
    const out = await this.script('list', { ...args, max: MAX_WIRE }, 20000);
    const table = parseList(out, { origin, max, os: this.os });
    table.ms = Math.round(performance.now() - t0);
    table.args = args;
    table.at = Date.now();
    this.tables[desktop] = table;
    return role || name ? { ...table, elements: find(table.elements, { role, name }) } : table;
  }

  get(desktop, n) {
    return this.tables[desktop]?.elements.find((e) => e.n === n) ?? null;
  }

  // A click at x,y without the pointer: the smallest element of the last list under the point that takes a press (or a text
  // field, which takes the focus). Returns the element, or null when none fits, the list is old or the app refuses: then the
  // caller clicks with the pointer. Never throws.
  async pressAt(desktop, x, y) {
    const t = this.tables[desktop];
    if (!t || Date.now() - (t.at ?? 0) > FRESH_MS) return null;
    const area = (e) => e.bounds.w * e.bounds.h;
    const hit = t.elements.filter((e) => e.enabled && !e.password && e.bounds && x >= e.bounds.x && x < e.bounds.x + e.bounds.w
      && y >= e.bounds.y && y < e.bounds.y + e.bounds.h
      && (e.actions?.length > 0 || (this.os === 'darwin' && PRESS_ROLES.has(e.role)) || FOCUS_ROLES.has(e.role)))
      .sort((a, b) => area(a) - area(b))[0];
    if (!hit) return null;
    try {
      await this.act(desktop, hit.n, hit.actions?.length > 0 || PRESS_ROLES.has(hit.role) ? 'press' : 'focus');
      return hit;
    } catch {
      return null;
    }
  }

  // Act on element n of the last list. The script finds it again by its path and checks its role and name first, so
  // a window that changed since the list gets no action on the wrong element.
  async act(desktop, n, action, text) {
    if (!ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`);
    if (action === 'set_text' && (typeof text !== 'string' || text.length > 4000)) throw new Error('set_text needs a text of at most 4000 characters.');
    const t = this.tables[desktop];
    if (!t) throw new Error('List the elements first.');
    const el = this.get(desktop, n);
    if (!el) throw new Error(`No element #${n} in the last list.`);
    if (!el.enabled && action !== 'focus') throw new Error(`Element #${n} is disabled.`);
    const { args } = await this.target(desktop);
    const out = await this.script('act', { ...args, path: el.path, role: el.rawRole, name: el.rawName, action, ...(action === 'set_text' && { text }) }, 15000);
    let data;
    try { data = JSON.parse(String(out).trim()); } catch { throw new Error('The element reader gave no readable answer.'); }
    if (data?.ok !== true) {
      if (data?.code === 'stale') delete this.tables[desktop];
      throw scriptError(data, this.os);
    }
    if (el.bounds) {
      const c = { x: el.bounds.x + Math.round(el.bounds.w / 2), y: el.bounds.y + Math.round(el.bounds.h / 2) };
      this.desk.emit?.('cursor', { desktop, ...c, phase: action === 'press' ? 'click' : 'type' });
    }
    return el;
  }
}

// Elements whose role is role (same vocabulary) and whose name or value contains name, case-insensitive.
export function find(elements, { role, name } = {}) {
  const r = role ? normRole(role) : null;
  const q = name ? (cleanText(name) ?? '').toLowerCase() : null;
  return elements.filter((e) => (!r || e.role === r) && (!q || e.name.toLowerCase().includes(q) || (e.value ?? '').toLowerCase().includes(q)));
}
