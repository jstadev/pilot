// NativeDesk: the user's desktop on Windows and macOS through native input (nut-js). Same API and the same rule as
// the Linux Desk: the agent cursor glides first, a click borrows the user's pointer for one moment and gives it and the user's focus
// back, an action stops when the user moves the mouse. There is no second desktop: "own" work runs in the agent's own
// headless browser (src/web.js) and the shell.
import { spawn } from 'node:child_process';
import { keyArgs, run } from '../desk.js';
import { typeText } from '../type.js';
import { AUTOMATION_URL, MAC_SCREEN, OsHelper } from './input.js';
import { UserPointer, sleep } from './pointer.js';

export const DESKTOPS = ['own', 'user'];
// Longer text goes through the clipboard: typing it key by key takes seconds and a focus change would split it.
export const PASTE_AT = 200;
// Time the target app needs to read the clipboard after the paste keys, before the old content comes back.
const PASTE_HOLD_MS = 300;
// A window that just got the focus may drop the first keys.
const FOCUS_MS = 60;
// Typed text goes in runs this long, so the user's input stops it between runs.
const RUN = 24;
// The most keys one backspace call sends (the longest text dictation types).
export const BACKSPACE_MAX = 8000;
const NO_OWN = 'This computer has no second desktop for you. Use desktop "user" for the user screen, or the web tools with desktop "own" for your own browser.';

// Wtype key names (from keyArgs) -> nut-js Key names.
const KEY = { Return: 'Enter', Escape: 'Escape', Tab: 'Tab', BackSpace: 'Backspace', Delete: 'Delete', space: 'Space',
  Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Home: 'Home', End: 'End', Prior: 'PageUp', Next: 'PageDown', Insert: 'Insert',
  equal: 'Equal', minus: 'Minus' };
// macOS types these named keys by their character through the layout (cmd+= zooms on every layout).
const MAC_CHAR = { equal: '=', minus: '-' };
const MOD = { ctrl: 'LeftControl', shift: 'LeftShift', alt: 'LeftAlt', altgr: 'RightAlt' };
// System Events names of the modifiers (macOS keystroke).
const MAC_MOD = { ctrl: 'control down', shift: 'shift down', alt: 'option down', altgr: 'option down', logo: 'command down' };
// Types one character with modifiers through the active keyboard layout (key and modifiers come as argv, never as
// script text). Key codes are positions, not letters: on AZERTY code 0 is "q", so cmd+a by code would be cmd+q
// (freefall KeyboardLayout.swift).
const MAC_KEYSTROKE = 'function run(argv) { const using = argv.slice(1); Application("System Events").keystroke(argv[0], using.length ? { using } : {}); return "ok"; }';

// macOS privacy permissions. The check runs in a child process: macOS asks the app that started it (Pilot).
const ACCESS = {
  input: { name: 'Accessibility', why: 'it cannot use the mouse and keyboard', js: 'ObjC.import("ApplicationServices"); $.AXIsProcessTrusted()' },
  screen: { name: 'Screen Recording', why: 'it cannot see the screen', js: `${MAC_SCREEN} $.CGPreflightScreenCaptureAccess()`, restart: true },
};

// "mod" is the OS shortcut modifier: cmd on macOS, ctrl elsewhere (mod+v pastes everywhere).
export const osCombo = (combo, os) => (typeof combo === 'string' ? combo.replace(/(^|\+)mod(?=\+)/gi, `$1${os === 'darwin' ? 'cmd' : 'ctrl'}`) : combo);

// "ctrl+shift+t" -> nut-js Key names, e.g. ['LeftControl', 'LeftShift', 'T']. Same validation as Linux (keyArgs).
export function nutKeys(combo, os) {
  const a = keyArgs(osCombo(combo, os));
  const mods = a.filter((_, i) => a[i - 1] === '-M').map((m) => (m === 'logo' ? (os === 'darwin' ? 'LeftCmd' : 'LeftWin') : MOD[m]));
  const k = a[a.indexOf('-k') + 1];
  let key = KEY[k] ?? KEY[k.toLowerCase()];
  if (!key && /^[a-z]$/i.test(k)) key = k.toUpperCase();
  else if (!key && /^\d$/.test(k)) key = `Num${k}`;
  else if (!key && /^F([1-9]|1\d|2[0-4])$/i.test(k)) key = k.toUpperCase();
  if (!key) throw new Error(`Unknown key: ${k}`);
  return [...mods, key];
}

// macOS: osascript argv that types a character key with its modifiers by the layout, or null for a named key (Return,
// arrows, F-keys keep fixed codes, so nut-js sends them).
export function macKeystroke(combo) {
  const a = keyArgs(osCombo(combo, 'darwin'));
  const k = MAC_CHAR[a[a.indexOf('-k') + 1].toLowerCase()] ?? a[a.indexOf('-k') + 1];
  if (!/^[a-z0-9=-]$/i.test(k)) return null;
  const mods = a.filter((_, i) => a[i - 1] === '-M').map((m) => MAC_MOD[m]);
  return ['-l', 'JavaScript', '-e', MAC_KEYSTROKE, k.toLowerCase(), ...mods];
}

// The text of a missing permission: what is missing and the steps to give it.
export function accessError(kind) {
  const a = ACCESS[kind];
  return new Error(`Pilot has no ${a.name} permission, so ${a.why}. To give it: open System Settings, then Privacy & Security, then ${a.name}, and turn on Pilot.${a.restart ? ' Then quit Pilot and open it again.' : ' Then try again.'}`);
}

export class NativeDesk extends UserPointer {
  // nut: the nut-js module (tests pass a fake). exec: runs a program without a shell (the macOS permission check).
  // helper: the OS helpers (focused app, permissions, input watch); tests pass one with a fake spawn.
  constructor({ os = process.platform, nut, exec = run, helper } = {}) {
    super();
    if (os !== 'win32' && os !== 'darwin') throw new Error(`NativeDesk runs on Windows and macOS, not ${os}.`);
    this.os = os;
    this.exec = exec;
    this.osh = helper ?? new OsHelper({ os, exec });
    this.osh.on('input', (e) => this.userInput(e));
    // Without the watch the pointer check still guards each action (as on Linux); the feed says what is missing.
    this.osh.on('stopped', () => this.listenerCount('error') && this.emit('error', 'Pilot cannot watch your keyboard now, so only a mouse move stops the agent.'));
    this.lib = nut ? Promise.resolve(nut) : null;
    this.granted = new Set();
  }

  get ownUp() { return false; }

  // nut-js loads its native module on first use, so the daemon starts without it.
  nut() {
    this.lib ??= import('@nut-tree-fork/nut-js').then((m) => {
      const n = m.default ?? m;
      // No pause between keys and clicks: the guard and the settle time of UserPointer give the timing.
      n.keyboard.config.autoDelayMs = 0;
      n.mouse.config.autoDelayMs = 0;
      return n;
    });
    return this.lib;
  }

  async start() {}

  close() { this.osh.close(); }

  // { app, title } of the user's focused window, or null.
  focusedApp() { return this.osh.focusedApp(); }

  // The OS permissions Pilot needs, each with the System Settings link that turns it on.
  permissions() { return this.osh.permissions(); }

  setPeek(on) {
    if (!on) return;
    this.emit('error', 'Peek shows the agent\'s own desktop. This computer has none.');
    this.emit('peekoff');
  }

  check(desktop) {
    if (!DESKTOPS.includes(desktop)) throw new Error(`Unknown desktop: ${desktop}`);
    if (desktop === 'own') throw new Error(NO_OWN);
  }

  // macOS: throw the steps when a permission is missing. A granted one is not checked again.
  async access(kind) {
    if (this.os !== 'darwin' || this.granted.has(kind)) return;
    const out = await this.exec('osascript', ['-l', 'JavaScript', '-e', ACCESS[kind].js], { timeout: 5000 }).catch(() => '');
    if (String(out).trim() !== 'true') throw accessError(kind);
    this.granted.add(kind);
  }

  // Read each time: the display or its scale can change at any moment.
  async size(desktop) {
    this.check(desktop);
    const n = await this.nut();
    return { w: await n.screen.width(), h: await n.screen.height() };
  }

  // The one screen nut-js grabs, as the monitor list of the tools. Another monitor name is an error with the real name.
  async monitors(desktop) {
    const { w, h } = await this.size(desktop);
    this.known = [{ name: 'main', x: 0, y: 0, w, h, scale: 1, main: true }];
    return this.known;
  }

  monitorSummary() { return this.known?.length ? `main ${this.known[0].w}x${this.known[0].h} at 0,0 (main)` : ''; }

  async region(desktop, monitor) {
    const [m] = await this.monitors(desktop);
    if (monitor !== undefined && monitor !== null && !['main', 'all'].includes(monitor)) throw new Error(`No monitor named "${monitor}". Monitors: main ${m.w}x${m.h}.`);
    return { ...m, name: monitor === 'all' ? 'all' : m.name };
  }

  // JPEG of the user's screen at the size of size() times scale (a HiDPI grab has more pixels than points). monitor: only
  // the one screen exists here, so "main" and "all" are the same.
  async screenshot(desktop, { scale = 1, quality = 80, monitor } = {}) {
    this.check(desktop);
    if (monitor !== undefined) await this.region(desktop, monitor);
    await this.access('screen');
    const n = await this.nut();
    const s = await this.size(desktop);
    const img = n.imageToJimp(await n.screen.grab());
    img.resize(Math.round(s.w * scale), Math.round(s.h * scale)).quality(quality);
    return img.getBufferAsync('image/jpeg');
  }

  async findText(desktop) {
    this.check(desktop);
    throw new Error('Text search on the screen is not available on this computer. Take a screenshot and read it.');
  }

  // ---- the user's pointer and windows (the OS parts of UserPointer) ----

  async userPos() {
    const p = await (await this.nut()).mouse.getPosition();
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }

  async userMove(x, y) {
    const n = await this.nut();
    await this.osh.post(() => n.mouse.setPosition(new n.Point(Math.round(x), Math.round(y))));
    this.userSet = { x: Math.round(x), y: Math.round(y) };
  }

  // Window ids are the OS window handles. nut-js keeps the handle in a field it does not document.
  async active() {
    try { return (await (await this.nut()).getActiveWindow()).windowHandle ?? null; } catch { return null; }
  }

  async focusAddr(id) {
    if (!Number.isInteger(id)) throw new Error(`Bad window id: ${id}`);
    const n = await this.nut();
    if (!(await new n.Window(n.providerRegistry, id).focus())) throw new Error('The window did not take the focus.');
    await sleep(FOCUS_MS);
  }

  async windows(desktop) {
    this.check(desktop);
    await this.access('input');
    const n = await this.nut();
    const [list, act] = await Promise.all([n.getWindows(), this.active()]);
    const out = [];
    for (const w of list) {
      const [title, r] = await Promise.all([w.getTitle().catch(() => ''), w.getRegion().catch(() => null)]);
      if (!title || !r || r.width <= 0 || r.height <= 0) continue;
      out.push({ id: w.windowHandle, app: '', title, focused: w.windowHandle === act, x: r.left, y: r.top, w: r.width, h: r.height });
    }
    return out;
  }

  async focus(desktop, match) {
    this.check(desktop);
    const q = match.toLowerCase();
    const win = (await this.windows(desktop)).find((w) => w.title.toLowerCase().includes(q));
    if (!win) throw new Error(`No window matches "${match}".`);
    await this.focusAddr(win.id);
    this.target = win.id;
    return win;
  }

  // The window keys and text go to: the one the agent last clicked or focused while it exists, else the user's focused one.
  async targetWindow() {
    const list = await this.windows('user');
    const userWin = await this.active();
    const win = list.find((w) => w.id === this.target) ?? list.find((w) => w.id === userWin) ?? null;
    if (!win) throw new Error('No window on the user screen to send keys to.');
    return { win, userWin };
  }

  // ---- input ----

  // While the agent uses the user's screen, the OS watch reports the user's own input (the user wins). It ends with the turn.
  glide(...a) {
    this.osh.watch(true);
    return super.glide(...a);
  }

  hideCursor() {
    super.hideCursor();
    this.osh.watch(false);
  }

  async move(desktop, x, y) {
    this.check(desktop);
    await this.access('input');
    await this.glide(x, y);
    await this.userMove(x, y);
  }

  async click(desktop, x, y, { button = 'left', double = false } = {}) {
    this.check(desktop);
    const n = await this.nut();
    const b = { left: n.Button.LEFT, middle: n.Button.MIDDLE, right: n.Button.RIGHT }[button];
    if (b === undefined) throw new Error(`Bad button: ${button}`);
    await this.access('input');
    const home = await this.glide(x, y, 'click');
    await this.borrow(home, x, y, () => this.osh.post(() => (double ? n.mouse.doubleClick(b) : n.mouse.click(b))), { refocus: button !== 'right' });
  }

  async drag(desktop, x1, y1, x2, y2) {
    this.check(desktop);
    await this.access('input');
    const n = await this.nut();
    const steps = 8;
    const home = await this.glide(x1, y1, 'drag');
    await this.borrow(home, x1, y1, async () => {
      await this.osh.post(() => n.mouse.pressButton(n.Button.LEFT));
      try {
        for (let i = 1; i <= steps; i++) {
          await sleep(30);
          const x = Math.round(x1 + ((x2 - x1) * i) / steps), y = Math.round(y1 + ((y2 - y1) * i) / steps);
          await this.userMove(x, y);
          this.emit('cursor', { desktop: 'user', x, y, phase: 'drag' });
        }
      } finally {
        await this.osh.post(() => n.mouse.releaseButton(n.Button.LEFT));
      }
    });
  }

  async scroll(desktop, direction, amount = 5, x, y) {
    this.check(desktop);
    const fn = { up: 'scrollUp', down: 'scrollDown', left: 'scrollLeft', right: 'scrollRight' }[direction];
    if (!fn) throw new Error(`Bad direction: ${direction}`);
    await this.access('input');
    const n = await this.nut();
    const has = Number.isFinite(x) && Number.isFinite(y);
    const p = has ? { x, y } : (this.userSet ?? (await this.userPos()));
    const home = await this.glide(p.x, p.y);
    const wheel = () => this.osh.post(() => n.mouse[fn](amount));
    if (has) await this.borrow(home, x, y, wheel, { refocus: false });
    else await wheel();
  }

  // Text for the agent's type tool: to the target window, the user's focus comes back after.
  async type(desktop, text) {
    this.check(desktop);
    await this.access('input');
    const { win, userWin } = await this.targetWindow();
    await this.glide(Math.round(win.x + win.w / 2), Math.round(win.y + win.h / 2), 'type');
    await this.within(win.id, userWin, () => this.write(text));
  }

  async key(desktop, combo) {
    this.check(desktop);
    const keys = nutKeys(combo, this.os);
    await this.access('input');
    const { win, userWin } = await this.targetWindow();
    await this.glide(Math.round(win.x + win.w / 2), Math.round(win.y + win.h / 2), 'type');
    await this.within(win.id, userWin, () => this.combo(combo, keys));
  }

  async press(keys) {
    const n = await this.nut();
    await this.osh.post(() => n.keyboard.type(...keys.map((k) => n.Key[k])));
  }

  // A key combo into the focused window. macOS sends character keys through the layout (System Events).
  async combo(combo, keys = nutKeys(combo, this.os)) {
    const mac = this.os === 'darwin' ? macKeystroke(combo) : null;
    if (!mac) return this.press(keys);
    try {
      await this.osh.post(() => this.exec('osascript', mac, { timeout: 5000 }));
    } catch (e) {
      if (/-1743/.test(e.message)) throw new Error(`Pilot may not control System Events, so it cannot press ${combo}. To allow it: open ${AUTOMATION_URL}, then turn on System Events under Pilot.`);
      if (/-1719|-25211|assistive/i.test(e.message)) { this.granted.delete('input'); throw accessError('input'); }
      throw e;
    }
  }

  // Keys into the focused window, e.g. ['BackSpace', 'shift+Return'] (dictation edits): no glide, no focus change.
  // Every combo is checked before the first key goes.
  async pressKeys(combos) {
    if (!Array.isArray(combos) || !combos.length || combos.length > BACKSPACE_MAX) throw new Error('Pilot can press 1 to 8000 keys at a time.');
    const keys = combos.map((c) => nutKeys(c, this.os));
    await this.access('input');
    try {
      for (let i = 0; i < combos.length; i++) await this.combo(combos[i], keys[i]);
    } catch (e) {
      throw new Error(`Pressing keys in your window failed: ${String(e.message).split('\n')[0].slice(0, 160)}`);
    }
  }

  // Backspace n times in the focused window (dictation takes back text it typed).
  async backspace(n) {
    if (!Number.isInteger(n) || n < 0 || n > BACKSPACE_MAX) throw new Error(`Bad backspace count: ${n}`);
    if (!n) return;
    await this.access('input');
    const nut = await this.nut();
    await this.osh.post(async () => { for (let i = 0; i < n; i++) await nut.keyboard.type(nut.Key.Backspace); });
  }

  // Text into the focused window, layout-independent (nut-js sends Unicode key events). Long text and characters
  // outside the 16-bit plane (an emoji is two UTF-16 units, a Unicode key event carries one) go by the clipboard,
  // unless the user's clipboard holds more than plain text: then they go by keys too.
  // Line breaks and tabs are the Enter and Tab keys: apps ignore them as Unicode events (freefall act/windows.py).
  // The user's own input stops the typing between runs (Windows; macOS cannot tell the user's input from Pilot's while it types).
  async write(text) {
    const t = text.replace(/\r\n?/g, '\n');
    // A clipboard with more than plain text (an image, HTML, files) cannot come back whole: it stays untouched.
    if ((t.length >= PASTE_AT || /[\u{10000}-\u{10FFFF}]/u.test(t)) && !(await this.osh.clipboardRich())) return this.paste(t);
    await this.access('input');
    const n = await this.nut();
    const start = Date.now();
    for (const part of t.split(/([\n\t])/)) {
      for (let i = 0; i < part.length; i += RUN) {
        this.checkInput(start);
        const chunk = part.slice(i, i + RUN);
        await this.osh.post(() => n.keyboard.type(chunk === '\n' ? n.Key.Enter : chunk === '\t' ? n.Key.Tab : chunk));
      }
    }
  }

  // Paste through the clipboard and put the user's text back after. Only for a clipboard of plain text or nothing (write).
  async paste(text) {
    await this.access('input');
    const n = await this.nut();
    const old = await n.clipboard.getContent().catch(() => '');
    await n.clipboard.setContent(text);
    try {
      await this.combo('mod+v');
      await sleep(PASTE_HOLD_MS);
    } finally {
      if (old) await n.clipboard.setContent(old).catch((e) => this.emit('error', `Your clipboard could not be restored: ${e.message}`));
    }
  }

  // Dictation: the same spacing, retry and error text as Linux (type.js).
  typeText(text, opts) {
    return typeText(text, { ...opts, write: (t) => this.write(t) });
  }

  // A GUI app by a shell command, detached: it outlives Pilot.
  async launch(desktop, command) {
    this.check(desktop);
    if (/[\n\r]/.test(command)) throw new Error('One line only.');
    const child = spawn(command, { shell: true, detached: true, stdio: 'ignore' });
    child.on('error', (e) => this.emit('error', `Start failed: ${e.message}`));
    child.unref();
  }
}
