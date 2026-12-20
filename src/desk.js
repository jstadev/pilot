// Desk: the two desktops the agent can work on.
// "own"  = the agent's headless sway (deploy/pilot-desk.service). It has its own seat and cursor, so input there never
//          touches the user's screen. Pilot reaches it through $runtime/own.env (WAYLAND_DISPLAY, SWAYSOCK).
// "user" = the user's Hyprland. Before each input action the overlay glides the agent
//          cursor to the target, and the action stops when the user moved the mouse (user input wins).
//          Clicks borrow the user's pointer for one tick and put it back; keys go to the target window through Hyprland
//          without focusing it, so the user's pointer and focus stay where they are. Text needs the focus for its typing time.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserPointer, sleep } from './platform/pointer.js';

export const DESKTOPS = ['own', 'user'];
let findSeq = 0;
const PEEK_MS = 500, PEEK_SCALE = 0.5, PEEK_FAILS = 3;
const SWAY_BUTTON = { left: 'button1', middle: 'button2', right: 'button3' };
const YDO_BUTTON = { left: '0xC0', right: '0xC1', middle: '0xC2' };
const YDO_DOWN = '0x40', YDO_UP = '0x80';
const HYPR_MODS = { ctrl: 'CTRL', shift: 'SHIFT', alt: 'ALT', logo: 'SUPER' };
const ADDRESS = /^0x[0-9a-f]+$/;
// Each wtype run makes a new virtual keyboard; a client that gets keys before it applied the new keymap drops them
// (measured on the own desktop: most Return keys lost). wtype -s waits that long after connecting.
export const WTYPE_WAIT = ['-s', '80'];
// The end of every wtype key run. wtype gives each key of a run a keycode in order, and GTK 3 drops a named key
// (BackSpace, Delete, arrows) that has the highest keycode of the keymap (measured on a headless sway: "-k BackSpace"
// lost every time, "-k BackSpace -k VoidSymbol" never). VoidSymbol takes that keycode and types nothing.
export const WTYPE_END = ['-k', 'VoidSymbol'];
// wtype reads its text with mbstowcs: without a UTF-8 locale every non-ASCII letter fails ("Failed to deencode input
// argv"), so Greek dictation was never typed. Keep a UTF-8 locale of the session, else use C.UTF-8.
export const utf8Lang = (lang = process.env.LANG) => /utf-?8/i.test(lang ?? '') ? lang : 'C.UTF-8';
// mod: the OS shortcut modifier (ctrl here, cmd on macOS).
const MODS = { mod: 'ctrl', ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', altgr: 'altgr', super: 'logo', logo: 'logo', win: 'logo', meta: 'logo', cmd: 'logo' };
const KEYS = { enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'BackSpace', delete: 'Delete', del: 'Delete',
  space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', insert: 'Insert' };

// Run a program without a shell. Resolves stdout (a Buffer when binary). Rejects with the first stderr line.
export function run(cmd, args, { env, binary = false, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout, maxBuffer: 64 << 20, encoding: binary ? 'buffer' : 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const line = String(stderr || '').trim().split('\n')[0] || err.message;
      reject(new Error(`${cmd} failed: ${line}`.slice(0, 300)));
    });
  });
}

// "ctrl+shift+t" -> wtype arguments. Throws on an unknown modifier or a bad key name.
export function keyArgs(combo) {
  if (typeof combo !== 'string' || !/^[A-Za-z0-9_+\-]{1,40}$/.test(combo) || /\+\+|^\+|\+$/.test(combo)) throw new Error(`Bad key combo: ${combo}`);
  const parts = combo.split('+');
  const key = parts.pop();
  const mods = parts.map((m) => {
    const w = MODS[m.toLowerCase()];
    if (!w) throw new Error(`Unknown modifier: ${m}`);
    return w;
  });
  const k = KEYS[key.toLowerCase()] ?? key;
  return [...mods.flatMap((m) => ['-M', m]), '-k', k, ...mods.flatMap((m) => ['-m', m])];
}

// "ctrl+shift+t" -> { mods: 'CTRL SHIFT', key: 't' } for Hyprland send_key_state; null when it has no such mod (altgr).
export function hyprKey(combo) {
  const a = keyArgs(combo);
  const mods = a.filter((_, i) => a[i - 1] === '-M');
  if (mods.some((m) => !HYPR_MODS[m])) return null;
  return { mods: mods.map((m) => HYPR_MODS[m]).join(' '), key: a[a.indexOf('-k') + 1] };
}

// Tesseract TSV -> centres of the words (or word runs on one line) that contain the text, case-insensitive.
export function parseFind(tsv, text) {
  const q = text.toLowerCase().trim().replace(/\s+/g, ' ');
  if (!q) return [];
  const lines = new Map();
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c.length < 12 || !c[11].trim()) continue;
    const key = c.slice(1, 5).join('.');
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push({ x: +c[6], y: +c[7], w: +c[8], h: +c[9], t: c[11].trim() });
  }
  const out = [];
  for (const words of lines.values()) {
    let s = '';
    const at = words.map((w) => { const a = s.length; s += (s ? ' ' : '') + w.t; return a + (a ? 1 : 0); });
    const low = s.toLowerCase();
    for (let i = low.indexOf(q); i !== -1; i = low.indexOf(q, i + 1)) {
      const hit = words.filter((w, n) => at[n] < i + q.length && at[n] + w.t.length > i);
      const x1 = Math.min(...hit.map((w) => w.x)), y1 = Math.min(...hit.map((w) => w.y));
      const x2 = Math.max(...hit.map((w) => w.x + w.w)), y2 = Math.max(...hit.map((w) => w.y + w.h));
      out.push({ x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), text: hit.map((w) => w.t).join(' ') });
    }
  }
  return out;
}

// The browser profiles live in the state folder of the instance, and each instance has its own CDP ports (a dev copy
// beside the live Pilot must not reach the live browsers).
// The most keys one backspace call sends (the longest text dictation types).
export const BACKSPACE_MAX = 8000;

// The quoted strings of one xprop line: 'WM_CLASS(STRING) = "navigator", "firefox"' -> ['navigator', 'firefox'].
export function xpropStrings(line) {
  return [...String(line ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'));
}

// Monitors -> { x, y, w, h, monitors }: the box around all monitors in layout pixels (logical, after scale and
// rotation). x,y is its top-left corner; a screenshot of the whole desktop starts there. The agent's points are
// relative to it, so a monitor left of or above the main one (negative position) still maps.
export function layoutOf(monitors) {
  if (!monitors.length) throw new Error('No monitor is on.');
  const x = Math.min(...monitors.map((m) => m.x)), y = Math.min(...monitors.map((m) => m.y));
  const w = Math.max(...monitors.map((m) => m.x + m.w)) - x, h = Math.max(...monitors.map((m) => m.y + m.h)) - y;
  return { x, y, w, h, monitors };
}

// hyprctl monitors -j -> monitors in layout pixels. width and height are mode pixels: divide by the scale, and swap
// them for a monitor turned by 90 or 270 degrees (transform 1, 3, 5, 7).
export function hyprMonitors(list) {
  return list.filter((m) => !m.disabled && m.width > 0 && m.height > 0).map((m) => {
    const s = m.scale > 0 ? m.scale : 1, turn = m.transform % 2 === 1;
    return { name: String(m.name), x: m.x, y: m.y, w: Math.round((turn ? m.height : m.width) / s), h: Math.round((turn ? m.width : m.height) / s), scale: s, ...(m.focused ? { focused: true } : {}) };
  });
}

// The monitor the agent works on when a tool names none: the setting mainScreen (a monitor name), else the monitor that
// had the focus when Pilot started, else the one at 0,0, else the first. monitors are in compositor pixels (raw x,y).
export function mainMonitor(monitors, { setting = 'auto', focused = null } = {}) {
  const named = (n) => (n && n !== 'auto' ? monitors.find((m) => m.name === n) : null);
  return named(setting) ?? named(focused) ?? monitors.find((m) => m.x === 0 && m.y === 0) ?? monitors[0];
}

// One line per monitor for the agent: name, size, position in the agent's pixels (the layout box starts at 0,0), main.
export function describeMonitors(list) {
  return list.map((m) => `${m.name} ${m.w}x${m.h} at ${m.x},${m.y}${m.scale !== 1 ? ` scale ${m.scale}` : ''}${m.main ? ' (main)' : ''}`).join('; ');
}

// swaymsg -t get_outputs -> monitors: rect is in layout pixels already.
export function swayMonitors(list) {
  return list.filter((o) => o.active && o.rect?.width > 0).map((o) => ({ name: String(o.name), x: o.rect.x, y: o.rect.y, w: o.rect.width, h: o.rect.height, scale: o.scale || 1, ...(o.focused ? { focused: true } : {}) }));
}

// True when a command name (or path) is an executable file, found on PATH like a shell does.
export function onPath(name, PATH = process.env.PATH ?? '') {
  const ok = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
  return name.includes('/') ? ok(name) : PATH.split(path.delimiter).some((d) => d && ok(path.join(d, name)));
}

// The program a launch command starts: its first word after VAR=value words. null when a shell decides it (a builtin,
// quotes, a subshell): then no check runs before the start.
const SH_BUILTINS = new Set(['exec', 'cd', 'export', 'source', '.', 'eval', 'set', 'command', 'builtin']);
export function program(command) {
  const first = String(command).trim().split(/\s+/).find((w) => !/^\w+=/.test(w));
  return first && /^[\w./+@-]+$/.test(first) && !SH_BUILTINS.has(first) ? first : null;
}

// Terminals the agent can start, in order of choice: xdg-terminal-exec starts the user's default one.
export const TERMINALS = ['xdg-terminal-exec', 'foot', 'alacritty', 'kitty', 'ghostty', 'wezterm', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'];

// WAYLAND_DISPLAY and XDG_RUNTIME_DIR of the user's graphical session. Hyprland exports them to the systemd user session
// (uwsm); this process may run beside the agent's own sway, so its own env can name the wrong display. Typing
// (src/type.js) and taking text back (Desk.backspace) both use this, so both reach the same window.
// exec(cmd, args, opts) resolves stdout.
export async function userSession(exec = run) {
  const out = String(await exec('systemctl', ['--user', 'show-environment'], { timeout: 5000 }));
  const env = {};
  for (const line of out.split('\n')) {
    const m = /^(WAYLAND_DISPLAY|XDG_RUNTIME_DIR)=([\w./-]+)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  if (!env.WAYLAND_DISPLAY || !env.XDG_RUNTIME_DIR) throw new Error('Your desktop session is not known to systemd, so text cannot be typed.');
  return env;
}

export const STATE_DIR = path.join(os.homedir(), '.local/state/pilot');
export const CDP_PORTS = Object.freeze({ user: 9341, own: 9342 });

// The sway command that starts a shell command on the own desktop with a clean env. base64 keeps ; and , of the
// command away from the sway command parser (it splits commands there), and sway passes exec text to sh unchanged.
export function ownExec(command, ownEnv, stateDir = STATE_DIR, port = CDP_PORTS.own) {
  let cmd = command;
  const first = cmd.trim().split(/\s+/)[0];
  if (/(?:^|\/)(?:google-chrome(?:-stable)?|chromium|chrome)$/.test(first) && !/--user-data-dir/.test(cmd)) {
    cmd = `${cmd.trim()} --user-data-dir=${path.join(stateDir, 'chrome')} --ozone-platform=wayland --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`;
  }
  const b64 = Buffer.from(cmd).toString('base64');
  return `exec env -u DISPLAY WAYLAND_DISPLAY=${ownEnv.WAYLAND_DISPLAY} sh -c "$(echo ${b64} | base64 -d)"`;
}

export class Desk extends UserPointer {
  // stateDir and ports also go to the browser tools (src/web.js).
  // session: the env of the user's graphical session (which compositor runs: Hyprland, sway or X11).
  constructor({ runtime, home = os.homedir(), stateDir = STATE_DIR, ports = CDP_PORTS, exec = run, session = process.env } = {}) {
    super();
    if (!runtime) throw new Error('Desk needs a runtime dir');
    this.runtime = runtime;
    this.home = home;
    this.stateDir = stateDir;
    this.ports = ports;
    this.exec = exec;
    this.session = session;
    this.own = null;              // { WAYLAND_DISPLAY, SWAYSOCK } while up
    this.ownCursor = { x: 960, y: 540 };
    this.origin = { own: { x: 0, y: 0 }, user: { x: 0, y: 0 } };
    this.peekTimer = null;
    this.peekSeq = 0;
    this.peekBusy = false;
    this.peekFails = 0;           // failed frames in a row
    this.watcher = null;
    this.mainScreen = 'auto';     // setting mainScreen: a monitor name, or "auto"
    this.startFocus = null;       // the user's focused monitor when Pilot started
    this.known = {};              // desktop -> the monitors of the last layout read, for the tool descriptions
  }

  get ownUp() { return !!this.own; }

  async start() {
    fs.mkdirSync(this.runtime, { recursive: true, mode: 0o700 });
    try {
      this.watcher = fs.watch(this.runtime, (ev, name) => { if (name === 'own.env') this.refreshOwn(); });
      this.watcher.on('error', (e) => this.emit('error', `Runtime watch stopped: ${e.message}`));
    } catch (e) {
      this.emit('error', `Cannot watch the runtime dir: ${e.message}`);
    }
    await this.refreshOwn();
    // The monitor that has the focus now is the main one for "auto". No Hyprland, no layout: the monitor at 0,0 is.
    try { this.startFocus = hyprMonitors(JSON.parse(await this.hypr('monitors', '-j'))).find((m) => m.focused)?.name ?? null; } catch { this.startFocus = null; }
    await this.layout('user').catch(() => {});
  }

  close() {
    this.setPeek(false);
    this.watcher?.close();
    this.watcher = null;
  }

  // Read own.env and ask sway for its version. Emits 'own' on a change.
  async refreshOwn() {
    let env = null;
    try {
      const txt = fs.readFileSync(path.join(this.runtime, 'own.env'), 'utf8');
      const kv = Object.fromEntries(txt.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      if (/^wayland-\d+$/.test(kv.WAYLAND_DISPLAY) && /^\/[\w./-]+\.sock$/.test(kv.SWAYSOCK)) {
        env = { WAYLAND_DISPLAY: kv.WAYLAND_DISPLAY, SWAYSOCK: kv.SWAYSOCK };
        await this.exec('swaymsg', ['-s', env.SWAYSOCK, '-t', 'get_version'], { env: this.env('own', env) });
      }
    } catch {
      env = null;
    }
    const was = this.ownUp;
    this.own = env;
    if (was !== this.ownUp) this.emit('own', this.ownUp ? 'up' : 'down');
    return this.ownUp;
  }

  env(desktop, own = this.own) {
    const rt = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
    const base = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: this.home, LANG: utf8Lang(), LC_ALL: utf8Lang(), XDG_RUNTIME_DIR: rt };
    if (desktop === 'own') return { ...base, WAYLAND_DISPLAY: own?.WAYLAND_DISPLAY ?? '', SWAYSOCK: own?.SWAYSOCK ?? '' };
    let sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
    if (!sig) {
      try {
        const dir = path.join(rt, 'hypr');
        sig = fs.readdirSync(dir).map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.n;
      } catch { sig = undefined; }
    }
    return { ...base, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-1', HYPRLAND_INSTANCE_SIGNATURE: sig ?? '', YDOTOOL_SOCKET: path.join(rt, '.ydotool_socket') };
  }

  check(desktop) {
    if (!DESKTOPS.includes(desktop)) throw new Error(`Unknown desktop: ${desktop}`);
    if (desktop === 'own' && !this.own) throw new Error('The agent\'s own desktop is not running.');
  }

  sway(...cmds) {
    return this.exec('swaymsg', ['-s', this.own.SWAYSOCK, cmds.join('; ')], { env: this.env('own') });
  }

  hypr(...args) { return this.exec('hyprctl', args, { env: this.env('user') }); }

  // The monitor layout of a desktop, read each time: a monitor can come, go, move or change its scale at any moment.
  // Own desktop: sway outputs; the user's desktop: Hyprland monitors. Each read also sets the origin that maps the agent's points to the layout.
  async layout(desktop) {
    this.check(desktop);
    let mons;
    if (desktop === 'own') mons = swayMonitors(JSON.parse(await this.exec('swaymsg', ['-s', this.own.SWAYSOCK, '-r', '-t', 'get_outputs'], { env: this.env('own') })));
    else mons = hyprMonitors(JSON.parse(await this.hypr('monitors', '-j')));
    const l = layoutOf(mons);
    this.origin[desktop] = { x: l.x, y: l.y };
    const main = mainMonitor(mons, { setting: this.mainScreen, focused: this.startFocus })?.name;
    this.known[desktop] = mons.map((m) => ({ name: m.name, x: m.x - l.x, y: m.y - l.y, w: m.w, h: m.h, scale: m.scale, main: m.name === main }));
    return l;
  }

  // The monitors of a desktop in the agent's pixels, read now (a monitor can come or go at any time).
  async monitors(desktop) {
    await this.layout(desktop);
    return this.known[desktop];
  }

  // What the agent knew at the last read: for the description of a tool, which cannot wait for a read.
  monitorSummary(desktop = 'user') {
    return this.known[desktop]?.length ? describeMonitors(this.known[desktop]) : '';
  }

  // The part of the desktop a capture covers: a monitor by name, "all" (the whole box), or the main monitor when none is
  // named. { name, x, y, w, h, geo } in the agent's pixels; geo is the grim -g box in compositor pixels. Throws with the
  // monitor names when the name is not known.
  async region(desktop, monitor) {
    const l = await this.layout(desktop), list = this.known[desktop];
    let r;
    if (monitor === 'all') r = { name: 'all', x: 0, y: 0, w: l.w, h: l.h };
    else {
      r = monitor === undefined || monitor === null || monitor === 'main' ? list.find((m) => m.main) : list.find((m) => m.name === monitor);
      if (!r) throw new Error(`No monitor named "${monitor}". Monitors: ${describeMonitors(list)}.`);
    }
    return { name: r.name, x: r.x, y: r.y, w: r.w, h: r.h, geo: `${r.x + l.x},${r.y + l.y} ${r.w}x${r.h}` };
  }

  // Size of the whole desktop (all monitors) in pixels: the space of screenshots and of the agent's points.
  async size(desktop) {
    const { w, h } = await this.layout(desktop);
    return { w, h };
  }

  // Throw when x,y falls between monitors (the box around monitors of different sizes has dead corners).
  async onScreen(desktop, x, y) {
    const l = await this.layout(desktop);
    if (!l.monitors.some((m) => x + l.x >= m.x && x + l.x < m.x + m.w && y + l.y >= m.y && y + l.y < m.y + m.h)) {
      throw new Error(`Point ${x},${y} is on no monitor. Take a screenshot and use a point on a screen.`);
    }
  }

  // JPEG of a desktop. scale < 1 shrinks it. monitor: a monitor name, "all" or "main"; none = the whole desktop.
  async screenshot(desktop, { scale = 1, quality = 80, monitor } = {}) {
    this.check(desktop);
    const box = monitor === undefined ? [] : ['-g', (await this.region(desktop, monitor)).geo];
    return this.exec('grim', ['-t', 'jpeg', '-q', String(quality), '-s', String(scale), ...box, '-'], { env: this.env(desktop), binary: true });
  }

  // Centres of the matches in the agent's pixels, also on a monitor that does not start at 0,0.
  async findText(desktop, text, { monitor } = {}) {
    this.check(desktop);
    const r = monitor === undefined ? null : await this.region(desktop, monitor);
    // OCR reads small terminal fonts much better at 2x; the centres are scaled back to screen pixels.
    const png = await this.exec('grim', ['-t', 'png', '-s', '2', ...(r ? ['-g', r.geo] : []), '-'], { env: this.env(desktop), binary: true });
    // One file per call: two calls at once must not read or remove the other's image.
    const file = path.join(this.runtime, `find-${process.pid}-${++findSeq}.png`);
    fs.writeFileSync(file, png, { mode: 0o600 });
    try {
      const hits = parseFind(await this.exec('tesseract', [file, '-', '--psm', '11', 'tsv'], { timeout: 60000 }), text);
      return hits.map((h) => ({ ...h, x: Math.round(h.x / 2) + (r?.x ?? 0), y: Math.round(h.y / 2) + (r?.y ?? 0) }));
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  // { app, title } of the user's focused window, or null when none has the focus or the desktop is not known.
  // Hyprland (hyprctl), sway (swaymsg) or X11 (xprop). Text for dictation context only: never an error.
  async focusedApp() {
    const pick = (app, title) => (app || title ? { app: String(app ?? '').slice(0, 200), title: String(title ?? '').slice(0, 500) } : null);
    try {
      if (this.env('user').HYPRLAND_INSTANCE_SIGNATURE) {
        const w = JSON.parse(await this.hypr('activewindow', '-j'));
        return pick(w.class, w.title);
      }
      const { SWAYSOCK, DISPLAY } = this.session;
      if (SWAYSOCK && /^\/[\w./-]+$/.test(SWAYSOCK)) {
        const tree = JSON.parse(await this.exec('swaymsg', ['-s', SWAYSOCK, '-r', '-t', 'get_tree'], { timeout: 3000 }));
        const find = (n) => (n.focused && n.pid ? n : [...(n.nodes ?? []), ...(n.floating_nodes ?? [])].reduce((f, c) => f ?? find(c), null));
        const w = find(tree);
        return w ? pick(w.app_id ?? w.window_properties?.class, w.name) : null;
      }
      if (DISPLAY && /^[\w.-]*:\d+(\.\d+)?$/.test(DISPLAY)) {
        const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: this.home, DISPLAY, LANG: utf8Lang(), ...(this.session.XAUTHORITY && { XAUTHORITY: this.session.XAUTHORITY }) };
        // A window manager writes "window id # 0x3a00007"; a bare number is the same id.
        const id = /(?:#|=)\s*(0x[0-9a-f]+|\d+)\s*$/im.exec(await this.exec('xprop', ['-root', '_NET_ACTIVE_WINDOW'], { env, timeout: 3000 }))?.[1];
        if (!id || !Number(id)) return null;
        const lines = String(await this.exec('xprop', ['-id', id, 'WM_CLASS', '_NET_WM_NAME', 'WM_NAME'], { env, timeout: 3000 })).split('\n');
        const prop = (name) => xpropStrings(lines.find((l) => l.startsWith(`${name}(`)));
        return pick(prop('WM_CLASS').at(-1), prop('_NET_WM_NAME')[0] ?? prop('WM_NAME')[0]);
      }
    } catch {
      return null;
    }
    return null;
  }

  // Linux asks for no permission: the list is empty.
  async permissions() { return []; }

  // Backspace n times in the user's focused window (dictation takes back text it typed). One wtype run.
  async backspace(n) {
    if (!Number.isInteger(n) || n < 0 || n > BACKSPACE_MAX) throw new Error(`Bad backspace count: ${n}`);
    if (!n) return;
    const env = { ...this.env('user'), ...(await userSession(this.exec)) };
    await this.exec('wtype', [...WTYPE_WAIT, ...Array.from({ length: n }, () => ['-k', 'BackSpace']).flat(), ...WTYPE_END], { env, timeout: 30000 });
  }

  // ---- the user's cursor: glide and guard ----

  async userPos() {
    const m = String(await this.hypr('cursorpos')).match(/(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/);
    if (!m) throw new Error('Cannot read the cursor position.');
    const o = this.origin.user;
    return { x: Math.round(+m[1]) - o.x, y: Math.round(+m[2]) - o.y };
  }

  // ---- the user's windows: focus and target ----

  async active() {
    try { return JSON.parse(await this.hypr('activewindow', '-j')).address ?? null; } catch { return null; }
  }

  async focusAddr(address) {
    if (!ADDRESS.test(address)) throw new Error(`Bad window address: ${address}`);
    await this.hypr('dispatch', `hl.dsp.focus({window="address:${address}"})`);
  }

  // The window keys and text go to: the one the agent last clicked or focused while it exists, else the user's focused one.
  async targetWindow() {
    const list = JSON.parse(await this.hypr('clients', '-j'));
    const userWin = await this.active();
    const win = list.find((c) => c.address === this.target) ?? list.find((c) => c.address === userWin) ?? null;
    if (!win || !ADDRESS.test(win.address)) throw new Error('No window on the user screen to send keys to.');
    return { win, userWin };
  }

  // One key down and up, sent by Hyprland to that window without focusing it.
  async sendKey(address, { mods, key }) {
    for (const state of ['down', 'up']) {
      const out = String(await this.hypr('dispatch', `hl.dsp.send_key_state({mods="${mods}", key="${key}", state="${state}", window="address:${address}"})`)).trim();
      if (out !== 'ok') throw new Error(`send_key_state: ${out.split('\n')[0].slice(0, 100)}`);
    }
  }

  // wtype into a window that is not focused: focus it, type, give the user's focus back. Text always goes this way: a Wayland
  // client reads the clipboard only while it has the focus, so a paste by send_key_state cannot work.
  // wtype types into whatever window has the focus: a focus that did not move there, or moved away since the check (a
  // new window, the user's own switch), would put the text into another window. Check it right before the keys go.
  wtypeTo(win, userWin, args) {
    return this.within(win.address, userWin, async () => {
      if ((await this.active()) !== win.address) throw new Error('The window lost the focus, so nothing was typed. Take a screenshot and try again.');
      return this.exec('wtype', [...WTYPE_WAIT, ...args], { env: this.env('user'), timeout: 120000 });
    });
  }

  async userMove(x, y) {
    const o = this.origin.user;
    await this.hypr('dispatch', `hl.dsp.cursor.move({x=${Math.round(x) + o.x},y=${Math.round(y) + o.y}})`);
    this.userSet = { x: Math.round(x), y: Math.round(y) };
  }

  ownMoveCmd(x, y) {
    this.ownCursor = { x: Math.round(x), y: Math.round(y) };
    this.emit('cursor', { desktop: 'own', ...this.ownCursor, phase: 'move' });
    const o = this.origin.own;
    return `seat seat0 cursor set ${this.ownCursor.x + o.x} ${this.ownCursor.y + o.y}`;
  }

  // ---- input ----

  async move(desktop, x, y) {
    this.check(desktop);
    await this.onScreen(desktop, x, y);
    if (desktop === 'own') return void await this.sway(this.ownMoveCmd(x, y));
    await this.glide(x, y);
    await this.userMove(x, y);
  }

  async click(desktop, x, y, { button = 'left', double = false } = {}) {
    this.check(desktop);
    if (!SWAY_BUTTON[button]) throw new Error(`Bad button: ${button}`);
    await this.onScreen(desktop, x, y);
    if (desktop === 'own') {
      const b = SWAY_BUTTON[button];
      const one = [`seat seat0 cursor press ${b}`, `seat seat0 cursor release ${b}`];
      await this.sway(this.ownMoveCmd(x, y), ...one);
      if (double) { await sleep(80); await this.sway(...one); }
      this.emit('cursor', { desktop: 'own', ...this.ownCursor, phase: 'click' });
      return;
    }
    const home = await this.glide(x, y, 'click');
    // -D: ms after each down and up (default 25). Short, so the user's pointer is away for less time.
    const args = double ? ['click', '--repeat', '2', '--next-delay', '15', YDO_BUTTON[button]] : ['click', '--next-delay', '8', YDO_BUTTON[button]];
    await this.borrow(home, x, y, () => this.exec('ydotool', args, { env: this.env('user') }), { refocus: button !== 'right' });
  }

  async drag(desktop, x1, y1, x2, y2) {
    this.check(desktop);
    const steps = 8;
    const at = (i) => [x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps];
    await this.onScreen(desktop, x1, y1);
    await this.onScreen(desktop, x2, y2);
    if (desktop === 'own') {
      await this.sway(this.ownMoveCmd(x1, y1), 'seat seat0 cursor press button1');
      this.emit('cursor', { desktop: 'own', ...this.ownCursor, phase: 'drag' });
      for (let i = 1; i <= steps; i++) { await sleep(30); await this.sway(this.ownMoveCmd(...at(i))); }
      await this.sway('seat seat0 cursor release button1');
      return;
    }
    const home = await this.glide(x1, y1, 'drag');
    await this.borrow(home, x1, y1, async () => {
      await this.exec('ydotool', ['click', YDO_DOWN], { env: this.env('user') });
      try {
        for (let i = 1; i <= steps; i++) {
          await sleep(30);
          const [x, y] = at(i);
          await this.userMove(x, y);
          this.emit('cursor', { desktop: 'user', x: Math.round(x), y: Math.round(y), phase: 'drag' });
        }
      } finally {
        await this.exec('ydotool', ['click', YDO_UP], { env: this.env('user') });
      }
    });
  }

  async type(desktop, text) {
    this.check(desktop);
    if (desktop === 'own') {
      this.emit('cursor', { desktop: 'own', ...this.ownCursor, phase: 'type' });
      return void await this.exec('wtype', [...WTYPE_WAIT, '--', text], { env: this.env('own'), timeout: 120000 });
    }
    const { win, userWin } = await this.targetWindow();
    await this.glide(Math.round(win.at[0] + win.size[0] / 2) - this.origin.user.x, Math.round(win.at[1] + win.size[1] / 2) - this.origin.user.y, 'type');
    await this.wtypeTo(win, userWin, ['--', text]);
  }

  async key(desktop, combo) {
    this.check(desktop);
    const args = keyArgs(combo);
    if (desktop === 'own') return void await this.exec('wtype', [...WTYPE_WAIT, ...args, ...WTYPE_END], { env: this.env('own') });
    const { win, userWin } = await this.targetWindow();
    await this.glide(Math.round(win.at[0] + win.size[0] / 2) - this.origin.user.x, Math.round(win.at[1] + win.size[1] / 2) - this.origin.user.y, 'type');
    const k = hyprKey(combo);
    try {
      if (!k) throw new Error('no Hyprland mod');
      await this.sendKey(win.address, k);
    } catch {
      await this.wtypeTo(win, userWin, [...args, ...WTYPE_END]);
    }
  }

  async scroll(desktop, direction, amount = 5, x, y) {
    this.check(desktop);
    const has = Number.isFinite(x) && Number.isFinite(y);
    if (has) await this.onScreen(desktop, x, y);
    if (desktop === 'own') {
      const b = { up: 'button4', down: 'button5', left: 'button6', right: 'button7' }[direction];
      if (!b) throw new Error(`Bad direction: ${direction}`);
      const cmds = has ? [this.ownMoveCmd(x, y)] : [];
      for (let i = 0; i < amount; i++) cmds.push(`seat seat0 cursor press ${b}`, `seat seat0 cursor release ${b}`);
      return void await this.sway(...cmds);
    }
    const d = { up: ['0', '1'], down: ['0', '-1'], left: ['-1', '0'], right: ['1', '0'] }[direction];
    if (!d) throw new Error(`Bad direction: ${direction}`);
    const p = has ? { x, y } : (this.userSet ?? (await this.userPos()));
    const home = await this.glide(p.x, p.y);
    const wheel = async () => { for (let i = 0; i < amount; i++) await this.exec('ydotool', ['mousemove', '--wheel', '-x', d[0], '-y', d[1]], { env: this.env('user') }); };
    if (has) await this.borrow(home, x, y, wheel, { refocus: false });
    else await wheel();
  }

  // ---- windows and apps ----

  async ownWindows() {
    const tree = JSON.parse(await this.exec('swaymsg', ['-s', this.own.SWAYSOCK, '-r', '-t', 'get_tree'], { env: this.env('own') }));
    const out = [];
    const walk = (n) => {
      if (n.pid && (n.type === 'con' || n.type === 'floating_con')) {
        out.push({ id: n.id, app: n.app_id ?? '', title: n.name ?? '', focused: !!n.focused, x: n.rect.x - this.origin.own.x, y: n.rect.y - this.origin.own.y, w: n.rect.width, h: n.rect.height });
      }
      for (const c of [...(n.nodes ?? []), ...(n.floating_nodes ?? [])]) walk(c);
    };
    walk(tree);
    return out;
  }

  async windows(desktop) {
    this.check(desktop);
    await this.layout(desktop);
    if (desktop === 'own') return this.ownWindows();
    const [list, act] = await Promise.all([this.hypr('clients', '-j'), this.active()]);
    const o = this.origin.user;
    return JSON.parse(list).map((c) => ({
      address: c.address, app: c.class, title: c.title, workspace: c.workspace?.id, focused: !!act && c.address === act,
      x: c.at[0] - o.x, y: c.at[1] - o.y, w: c.size[0], h: c.size[1],
    }));
  }

  // Focus the first window whose app id or title contains match (case-insensitive). Returns it.
  async focus(desktop, match) {
    this.check(desktop);
    const q = match.toLowerCase();
    const win = (await this.windows(desktop)).find((w) => w.app?.toLowerCase().includes(q) || w.title?.toLowerCase().includes(q));
    if (!win) throw new Error(`No window matches "${match}".`);
    if (desktop === 'own') await this.sway(`[con_id=${win.id}] focus`);
    else {
      await this.focusAddr(win.address);
      this.target = win.address;
    }
    return win;
  }

  // The first terminal of TERMINALS on PATH, or null: the launch tool names it, so the agent does not guess one.
  terminal() { return TERMINALS.find((t) => onPath(t, this.env('user').PATH)) ?? null; }

  async launch(desktop, command) {
    this.check(desktop);
    // sh would exit 127 inside sway or Hyprland and nothing would tell: check the program first.
    const prog = program(command);
    if (prog && !onPath(prog, this.env(desktop).PATH)) throw new Error(`${prog.split('/').pop()} is not installed.`);
    if (desktop === 'own') {
      // Wait for the new window, so typed text does not go out before the app can take it.
      const known = new Set((await this.ownWindows()).map((w) => w.id));
      await this.sway(ownExec(command, this.own, this.stateDir, this.ports.own));
      for (let i = 0; i < 25; i++) {
        await sleep(200);
        const win = (await this.ownWindows()).find((w) => !known.has(w.id));
        if (win) { await sleep(300); return win; }
      }
      return null;
    }
    if (/[\n\r]/.test(command)) throw new Error('One line only.');
    const lua = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await this.hypr('dispatch', `hl.dsp.exec_cmd("${lua}")`);
  }

  // ---- peek: frames of the own desktop for the overlay panel ----

  setPeek(on) {
    if (on && !this.peekTimer) {
      this.peekFails = 0;
      this.peekTimer = setInterval(() => this.peekFrame(), PEEK_MS);
      this.peekFrame();
    } else if (!on && this.peekTimer) {
      clearInterval(this.peekTimer);
      this.peekTimer = null;
    }
  }

  async peekFrame() {
    if (this.peekBusy || !this.own) return;
    this.peekBusy = true;
    try {
      const jpg = await this.screenshot('own', { scale: PEEK_SCALE, quality: 60 });
      if (!this.peekTimer) return;
      const seq = this.peekSeq++;
      const file = path.join(this.runtime, `peek-${seq % 2}.jpg`);
      fs.writeFileSync(`${file}.tmp`, jpg, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      const s = await this.size('own');
      this.peekFails = 0;
      this.emit('peek', {
        path: file, seq, w: Math.round(s.w * PEEK_SCALE), h: Math.round(s.h * PEEK_SCALE),
        cx: Math.round(this.ownCursor.x * PEEK_SCALE), cy: Math.round(this.ownCursor.y * PEEK_SCALE),
      });
    } catch (e) {
      // One error per run of failures. After 3 in a row peek turns off: 'peekoff' tells the daemon to update its state.
      const n = ++this.peekFails;
      if (n === 1) this.emit('error', `Peek frame failed: ${e.message}`);
      if (n === PEEK_FAILS && this.peekTimer) {
        this.setPeek(false);
        this.emit('peekoff');
        this.emit('error', 'Peek is off because 3 frames in a row failed.');
      }
      await this.refreshOwn();
    } finally {
      this.peekBusy = false;
    }
  }
}
