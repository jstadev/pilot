// Pilot desktop app, Electron main process. It runs the core (src/main.js createDaemon) in this process, joins it as one
// more control client (bridge.js), and shows the UI windows: pill, panel, settings, popups, agent cursor, peek, first
// run. The renderers reach the main process only through preload.cjs.
import { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, nativeTheme, safeStorage, screen, session, protocol, net, shell, systemPreferences, desktopCapturer, dialog } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDaemon, instance, runtimeDir } from '../src/main.js';
import * as settingsStore from '../src/settings.js';
import { IDS as PROVIDERS, byId, isCompat } from '../src/providers/catalog.js';
import { useCipher, useFile as useKeysFile } from '../src/providers/keys.js';
import { PERMISSIONS } from '../src/platform/input.js';
import { connect } from './bridge.js';
import { desktopEntry } from './desktop.js';
import { accelerator, command } from './keys.js';
import { prefs as openPrefs } from './prefs.js';
import { updater } from './updates.js';
import { FRAME, keyLabel, needsSignIn, popupSize, providerName } from './ui/lib.js';
import { dir, parse, pick, translator } from './ui/i18n.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const UI = pathToFileURL(path.join(here, 'ui', 'index.html')).href;
// A dev copy runs beside the installed app with its own name and data folder. On Linux the name also gives the window
// class and the Wayland app id ("pilot", or "pilot-dev" for PILOT_APP_NAME=Pilot-dev), so desktop rules can match it.
const appName = process.env.PILOT_APP_NAME || 'Pilot';
app.setName(appName);
if (process.platform === 'linux') {
  // The small 2D windows need no hardware compositing. Keep other platforms on their tested defaults.
  app.disableHardwareAcceleration();
  const id = appName.toLowerCase(), dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
  app.setDesktopName(`${id}.desktop`);
  try {
    desktopEntry({ id, name: appName, exec: process.env.APPIMAGE || process.execPath, dataHome,
      dataDirs: (process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean) });
  } catch (e) { console.error('pilot: could not write the desktop entry, so global hotkeys may not work:', e?.message); }
}
if (process.env.PILOT_APP_DATA) app.setPath('userData', path.resolve(process.env.PILOT_APP_DATA));
// Wayland has no global key grabs: Chromium asks the GlobalShortcuts portal instead.
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
delete process.env.ANTHROPIC_API_KEY;
protocol.registerSchemesAsPrivileged([{ scheme: 'pilot-peek', privileges: { standard: true, secure: true } }]);

const LOG_KEEP = 30;
const RESULTS_KEEP = 4;
const MOVE_MS = 250; // a window position is saved this long after the last move event
const SIGN_IN_CHECK_MS = 5000; // the longest wait for the sign-in status after an agent failure
const data = app.getPath('userData');
const stateDir = path.join(data, 'state');
const prefs = openPrefs(path.join(data, 'app.json'));
const last = { state: null, settings: null, log: [], peek: null, results: [], ask: '' };
const windows = new Map(); // view -> BrowserWindow
let daemon = null, bridge = null, tray = null, paused = false, boundKeys = '', speech = null, providers = null, updates = null;
let signInAsked = false; // the sign-in window opens once until the user closes it, not once per event
let ready = null; // the core start (start()); the windows load while it runs
let pillUp = null; // resolves when the pill asked for hello: its page is drawn
// Start-up timing lines: ms since the process started.
const bench = process.env.PILOT_BENCH === '1' ? (what) => console.log(`pilot-bench ${what} ${Math.round(performance.now())}`) : () => {};

// ---- UI language ----
// app/ui/i18n: the strings of the uiLanguage setting (or the OS language) go to the windows in hello, so their pages
// read no files (CSP default-src 'none'). English fills each missing key. pick() gives only a code of its list.
let ui = null;
function uiLanguage(setting = 'auto') {
  const lang = pick(setting, app.getPreferredSystemLanguages());
  if (ui?.setting === setting && ui.lang === lang) return false;
  const read = (code) => { try { return parse(fs.readFileSync(path.join(here, 'ui', 'i18n', `${code}.json`), 'utf8')); } catch { return {}; } };
  const english = read('en'), strings = lang === 'en' ? english : read(lang);
  ui = { setting, lang, dir: dir(lang), strings: { ...english, ...strings }, t: translator(strings, english) };
  return true;
}

// ---- Windows ----
// The `theme` setting: the renderers follow prefers-color-scheme, which follows nativeTheme.themeSource.
const THEMES = ['system', 'dark', 'light'];
const solidBg = () => (nativeTheme.shouldUseDarkColors ? '#0f0f12' : '#f6f6f8');
function applyTheme(theme) {
  nativeTheme.themeSource = THEMES.includes(theme) ? theme : 'system';
}
nativeTheme.on('updated', () => { for (const [view, w] of windows) if (!VIEWS[view].transparent && !w.isDestroyed()) w.setBackgroundColor(solidBg()); });
const glass = { frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false };
const VIEWS = {
  pill: { ...glass, width: 64, height: 40 }, // the 52 x 28 capsule and room for its shadow
  panel: { ...glass, width: 460, height: 420 }, // grows up from the pill; the page asks for its height (CALLS.resize)
  settings: { frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, width: 460, height: 620 },
  popups: { ...glass, ...popupSize(1), focusable: false, clickThrough: true },
  cursor: { ...glass, focusable: false, clickThrough: true, fullscreen: true },
  peek: { frame: false, resizable: true, alwaysOnTop: true, skipTaskbar: true, width: 480, height: 300 },
  firstrun: { frame: true, resizable: false, width: 560, height: 560, autoHideMenuBar: true },
  history: { frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, width: 520, height: 620 },
};

// The popups window stands above the pill (centred on it; at the bottom centre of the screen while there is no pill). Its box
// follows the popupScale setting (SPEC.md). The cards stack up from the bottom of the window, the newest nearest the pill.
const popupScale = () => last.settings?.values.popupScale ?? settingsStore.defaults().popupScale;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function popupBounds(width, height) {
  const area = screen.getPrimaryDisplay().workArea, pill = windows.get('pill');
  const b = pill && !pill.isDestroyed() ? pill.getBounds() : null;
  const cx = b ? b.x + b.width / 2 : area.x + area.width / 2, bottom = b ? b.y : area.y + area.height - 14;
  return { x: clamp(Math.round(cx - width / 2), area.x, area.x + area.width - width), y: clamp(Math.round(bottom - height), area.y, area.y + area.height - height) };
}
function fitPopups() {
  const win = windows.get('popups');
  if (!win || win.isDestroyed()) return;
  const size = popupSize(popupScale());
  win.setBounds({ ...size, ...popupBounds(size.width, size.height) });
}
// The panel: its bottom edge stands on the pill, so it grows up from it; `height` is what its page asked for.
function panelBounds(height) {
  const area = screen.getPrimaryDisplay().workArea, pill = windows.get('pill'), width = VIEWS.panel.width;
  const b = pill && !pill.isDestroyed() ? pill.getBounds() : null;
  const cx = b ? b.x + b.width / 2 : area.x + area.width / 2, bottom = b ? b.y + 6 : area.y + area.height - 14;
  const h = clamp(height, 160, area.height);
  return { width, height: h, x: clamp(Math.round(cx - width / 2), area.x, area.x + area.width - width), y: clamp(Math.round(bottom - h), area.y, area.y + area.height - h) };
}
function sizePanel(height) {
  const win = windows.get('panel');
  if (!win || win.isDestroyed()) return;
  // A window that cannot be resized by the user still takes the bounds that the program sets.
  win.setResizable(true);
  win.setBounds(panelBounds(height));
  win.setResizable(false);
}

// The agent cursor has one overlay window per display: "cursor" on the primary display, "cursor-<display id>" on the others.
const isCursor = (view) => view === 'cursor' || view.startsWith('cursor-');
const cursorKey = (d) => (d.id === screen.getPrimaryDisplay().id ? 'cursor' : `cursor-${d.id}`);
const cursorDisplay = (view) => screen.getAllDisplays().find((d) => cursorKey(d) === view) ?? screen.getPrimaryDisplay();
// The point of a cursor event (desktop pixels, the box around all monitors starts at 0,0) as a point of the screen in DIP.
// Windows reports physical pixels there; macOS and Linux report points.
function cursorPoint(ev) {
  const win = process.platform === 'win32';
  const rects = screen.getAllDisplays().map((d) => (win ? screen.dipToScreenRect(null, d.bounds) : d.bounds));
  const p = { x: ev.x + Math.min(...rects.map((r) => r.x)), y: ev.y + Math.min(...rects.map((r) => r.y)) };
  return win ? screen.screenToDipPoint(p) : p;
}
let cursorWatch = false;
// A cursor event goes to the overlay of the display that holds the point; the other overlays hide.
function routeCursor(ev) {
  if (!cursorWatch) {
    cursorWatch = true;
    screen.on('display-removed', (e, d) => { windows.get(cursorKey(d))?.destroy(); });
    screen.on('display-metrics-changed', () => { for (const [view, w] of windows) if (isCursor(view) && !w.isDestroyed()) w.setBounds(cursorDisplay(view).bounds); });
  }
  const pt = ev.phase === 'hide' ? null : cursorPoint(ev);
  const key = cursorKey(screen.getDisplayNearestPoint(pt ?? screen.getCursorScreenPoint()));
  const want = pt ? key : null;
  if (pt && !windows.has(key)) { waiting.set(key, []); open(key, { show: false }); }
  for (const [view, w] of windows) {
    if (!isCursor(view) || w.isDestroyed()) continue;
    const out = view === want ? { ...ev, x: pt.x, y: pt.y } : { ...ev, phase: 'hide' };
    if (waiting.has(view)) waiting.get(view).push(out);
    else w.webContents.send('ev', out);
  }
}

function place(view, opts) {
  const area = screen.getPrimaryDisplay().workArea, saved = prefs.get('pos.' + view);
  if (isCursor(view)) return cursorDisplay(view).bounds;
  if (saved) return { x: saved.x, y: saved.y };
  if (view === 'popups') return popupBounds(opts.width, opts.height);
  if (view === 'panel') return panelBounds(opts.height);
  const y = view === 'pill' ? area.y + area.height - opts.height - 14 : Math.round(area.y + (area.height - opts.height) / 2);
  return { x: Math.round(area.x + (area.width - opts.width) / 2), y };
}

function open(view, { show = true } = {}) {
  let win = windows.get(view);
  if (win && !win.isDestroyed()) {
    if (show) { if (view === 'panel') win.setBounds(panelBounds(win.getBounds().height)); win.show(); win.focus(); }
    return win;
  }
  const { clickThrough, fullscreen, ...opts } = VIEWS[isCursor(view) ? 'cursor' : view];
  if (view === 'popups') Object.assign(opts, popupSize(popupScale()));
  win = new BrowserWindow({
    ...(opts.transparent ? {} : { backgroundColor: solidBg() }),
    ...opts, ...place(view, opts), ...(fullscreen ? cursorDisplay(view).bounds : {}), show: false, title: 'Pilot',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
      // The pill captures the microphone: it must keep running while it has no focus.
      backgroundThrottling: view !== 'pill',
    },
  });
  windows.set(view, win);
  if (view === 'panel') {
    win.on('show', () => bridge?.send({ cmd: 'warm' }));
    // A click outside, or another window taking the focus, closes the panel back to the pill.
    if (process.env.PILOT_PANEL_STAY !== '1') win.on('blur', () => setTimeout(() => { if (!win.isDestroyed() && win.isVisible() && !win.isFocused()) win.hide(); }, 120));
  }
  if (clickThrough) win.setIgnoreMouseEvents(true);
  if (opts.alwaysOnTop) win.setAlwaysOnTop(true, isCursor(view) || view === 'popups' ? 'screen-saver' : 'floating');
  // Electron emits 'moved' (the end of a drag) only on macOS and Windows. On Linux 'move' comes many times during a
  // drag: the position is saved MOVE_MS after the last one.
  if (view === 'pill' || view === 'peek') {
    let timer = null;
    const save = () => { if (!win.isDestroyed()) { const [x, y] = win.getPosition(); prefs.set('pos.' + view, { x, y }); } };
    win.on(process.platform === 'linux' ? 'move' : 'moved', () => { clearTimeout(timer); timer = setTimeout(save, MOVE_MS); });
  }
  win.on('closed', () => { windows.delete(view); waiting.delete(view); if (view === 'firstrun') signInAsked = false; });
  win.loadURL(`${UI}?view=${isCursor(view) ? 'cursor' : view}`);
  if (show) {
    // A Wayland compositor does not paint a hidden window, so ready-to-show can stay out: the page load shows it too.
    const reveal = () => { if (!win.isDestroyed() && !win.isVisible()) opts.focusable === false ? win.showInactive() : win.show(); };
    win.once('ready-to-show', reveal);
    win.webContents.once('did-finish-load', reveal);
  }
  return win;
}

const viewOf = (sender) => [...windows].find(([, w]) => !w.isDestroyed() && w.webContents === sender)?.[0] ?? null;
const toAll = (channel, msg) => { for (const w of windows.values()) if (!w.isDestroyed()) w.webContents.send(channel, msg); };

// ---- Events from the core ----
// "Not signed in" from the agent opens the sign-in step; the raw text never shows.
function signInNeeded(ev) {
  const text = `Sign in to ${providerName(last.settings?.values) ?? 'the agent'} to continue.`;
  if (!signInAsked) { signInAsked = true; open('firstrun'); }
  return { ...ev, ...('message' in ev && { message: text }), ...('summary' in ev && { summary: text }), ...('text' in ev && { text }) };
}

// The popups and cursor windows load on their first event, not at start (one renderer process each). The events that
// come before their page asks for hello wait here, so the first popup or cursor move still shows.
// The popups window shows only the answer of a request: a `done` with ok true and a summary. No action, no failure.
const LAZY = { popups: (ev) => ev.ev === 'done' && ev.ok === true && !!ev.summary };
const waiting = new Map(); // view -> events
// The providers report every failed turn with one plain text (src/providers/common.js STOPPED), so the text cannot say
// "not signed in". After an agent failure the app asks the provider. The events wait meanwhile and keep their order.
let held = null; // events that wait for a sign-in check
const agentFailed = (ev) => (ev.ev === 'error' && ev.source === 'agent') || (ev.ev === 'done' && !ev.ok);
function onEvent(ev) {
  if (held) return void held.push(ev);
  if (agentFailed(ev) && !needsSignIn(ev) && providers) return void checkSignIn(ev);
  dispatch(needsSignIn(ev) ? signInNeeded(ev) : ev);
}
async function checkSignIn(first) {
  held = [first];
  const provider = last.settings?.values.provider ?? 'claude', text = first.message ?? first.summary;
  let out = false;
  try {
    const status = await Promise.race([providers.loginStatus(provider),
      new Promise((resolve) => setTimeout(resolve, SIGN_IN_CHECK_MS, null))]);
    out = status?.signedIn === false;
  } catch { out = false; } // an unknown status keeps the original text
  const list = held;
  held = null;
  // The feed line of the same failure (a log of kind error) gets the sign-in text too.
  const same = (ev) => agentFailed(ev) || (ev.ev === 'log' && ev.kind === 'error' && ev.text === text);
  for (const ev of list) dispatch(out && same(ev) ? signInNeeded(ev) : ev);
}
function dispatch(ev) {
  for (const [view, wants] of Object.entries(LAZY)) if (wants(ev) && !windows.has(view)) { waiting.set(view, []); open(view, { show: false }); }
  for (const [view, list] of waiting) if (LAZY[view](ev)) list.push(ev);
  if (ev.ev === 'state') {
    // The peek window follows the peek state, whoever switched it.
    if (ev.peek !== last.state?.peek) ev.peek ? open('peek', { show: true }) : windows.get('peek')?.hide();
    last.state = ev; pillShown(); trayMenu();
  }
  else if (ev.ev === 'settings') {
    last.settings = ev; applyTheme(ev.values.theme); fitPopups();
    if (uiLanguage(ev.values.uiLanguage)) trayMenu();
    bindKeys(ev.values.keys); pillShown();
  }
  else if (ev.ev === 'log') {
    last.log.push(ev); if (last.log.length > LOG_KEEP) last.log.shift();
    if (ev.kind === 'you' || ev.kind === 'typed') last.ask = ev.text;
  }
  // The results of the panel: the answers of requests, each with the words of the user before it (Run again).
  else if (ev.ev === 'done' && ev.ok === true && ev.summary) { last.results.push({ text: ev.summary, ask: last.ask }); if (last.results.length > RESULTS_KEEP) last.results.shift(); }
  else if (ev.ev === 'peek') last.peek = ev.path;
  // The core removed the cleared feed lines from its own list first: the cached copy follows it (the panel asks for it).
  else if (ev.ev === 'history_cleared' && daemon) last.log = daemon.log.slice(-LOG_KEEP);
  if (ev.ev === 'cursor' && ev.desktop === 'user') routeCursor(ev);
  else toAll('ev', ev);
  if (ev.ev !== 'level' && ev.ev !== 'state') pillShown(true);
}

// Pill "active": it hides 4 s after the last event while the mic is off and the agent is idle.
let hideTimer = null;
function pillShown(activity = false) {
  const pill = windows.get('pill'), s = last.state;
  if (!pill || pill.isDestroyed()) return;
  const idle = s && !s.listening && s.agent === 'idle', always = last.settings?.values.pill !== 'active';
  clearTimeout(hideTimer);
  if (always || !idle || activity) pill.showInactive();
  if (!always && idle) hideTimer = setTimeout(() => { if (!windows.get('panel')?.isVisible()) pill.hide(); }, 4000);
}

// ---- Global shortcuts ----
function bindKeys(keys) {
  const next = paused ? '' : JSON.stringify(keys);
  if (next === boundKeys) return;
  boundKeys = next;
  globalShortcut.unregisterAll();
  if (paused) return;
  for (const [name, hotkey] of Object.entries(keys)) {
    let ok = false;
    try { ok = globalShortcut.register(accelerator(hotkey), () => bridge.send(command(name, last.state))); } catch { ok = false; }
    if (ok) continue;
    console.error(`pilot: the ${name} key ${hotkey} did not register`);
    toAll('ev', { ev: 'error', source: 'settings', message: ui.t('hotkey.busy', { key: keyLabel(hotkey) }) });
  }
}

// ---- Tray ----
// A 32 px disc in the accent colour, drawn here so the app needs no image file.
function trayIcon() {
  const n = 32, px = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const d = Math.hypot(x - 15.5, y - 15.5), a = Math.max(0, Math.min(1, 13.5 - d));
    px.set([0x57, 0x77, 0xd9, Math.round(a * 255)], (y * n + x) * 4); // BGRA
  }
  return nativeImage.createFromBitmap(px, { width: n, height: n });
}
function status() {
  const s = last.state;
  if (paused) return ui.t('tray.paused');
  if (!s) return ui.t('tray.starting');
  if (s.listening) return ui.t('tray.listening');
  return ui.t(s.agent === 'idle' ? 'tray.ready' : 'tray.working');
}
function trayMenu() {
  if (!tray) return;
  tray.setToolTip(ui.t('tray.tooltip', { status: status() }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status(), enabled: false },
    { type: 'separator' },
    { label: ui.t('tray.open'), click: () => open('panel') },
    { label: ui.t('tray.settings'), click: () => open('settings') },
    { label: ui.t('tray.history'), click: () => open('history') },
    { label: ui.t(paused ? 'tray.resume' : 'tray.pause'), click: () => setPaused(!paused) },
    ...(updates?.version ? [{ label: ui.t('tray.update', { version: updates.version }), click: () => updates.run() }] : []),
    { label: ui.t('tray.checkUpdates'), click: () => updates?.check({ asked: true }) },
    { label: ui.t('tray.quit'), click: () => app.quit() },
  ]));
}
// Pause: the mic and the agent stop, and the hotkeys go free for other programs.
function setPaused(on) {
  paused = on;
  if (on) bridge?.send({ cmd: 'stop' });
  boundKeys = null;
  if (last.settings) bindKeys(last.settings.values.keys);
  trayMenu();
}

// ---- Updates (app/updates.js) ----
// A notice is a feed line of the panel; a result the user asked for also opens the panel.
function startUpdates() {
  updates = updater({
    current: app.getVersion(), dir: path.join(data, 'updates'),
    enabled: () => last.settings?.values.autoUpdate === true,
    notify: ({ key, vars, kind, asked }) => { dispatch({ ev: 'log', at: Date.now(), kind, text: ui.t(key, vars) }); if (asked) open('panel'); },
    offer: () => trayMenu(),
    // An AppImage was replaced in place: start the new file. The NSIS installer closes and restarts the app itself.
    apply: (res) => {
      if (res.action === 'restart') { app.relaunch({ execPath: res.path, args: process.argv.slice(1) }); app.quit(); }
      else if (res.action === 'quit') app.quit();
      else shell.showItemInFolder(res.path);
    },
  });
  updates.start();
}

// ---- Calls from the renderers (preload.cjs) ----
const MODELS_MS = 10000; // the daemon gives up after 8 s
const signing = new Set(); // providers with a sign-in in progress
const notYet = (what) => ({ error: `${what} is not in this build yet.` });
const DOCTOR_MS = 15000; // the checks run side by side, 6 s at most each
const MICS_MAX = 64;
async function modelCall(cmd, id) {
  if (typeof id !== 'string' || id.length > 80) return { error: 'Unknown model.' };
  await ready;
  return bridge ? bridge.request({ cmd, id }) : notYet('The voice list');
}
// macOS: an app opened from Downloads runs from a random read-only copy (App Translocation) that keeps no permission.
// One click moves Pilot to Applications; macOS then starts it from there. -> true when the app restarts.
async function offerMove() {
  if (process.platform !== 'darwin' || !app.isPackaged || app.isInApplicationsFolder()) return false;
  const { response } = await dialog.showMessageBox({ type: 'question', buttons: [ui.t('move.yes'), ui.t('move.no')],
    defaultId: 0, cancelId: 1, message: ui.t('move.title'), detail: ui.t('move.detail') });
  if (response !== 0) return false;
  try { return app.moveToApplicationsFolder(); } catch (e) {
    dialog.showErrorBox(ui.t('move.title'), ui.t('move.failed', { error: e?.message || '' }));
    return false;
  }
}
const CALLS = {
  // The pill draws at once and gets the core's state and settings as events; the other windows need the core's parts.
  hello: async (view) => { if (view === 'pill') { bench('pill'); pillUp?.(); } else await ready;
    const replay = waiting.get(view) ?? [];
    waiting.delete(view);
    return { view, replay, state: last.state, settings: last.settings, log: last.log, results: last.results, push: true,
    i18n: { setting: ui.setting, lang: ui.lang, dir: ui.dir, strings: ui.strings },
    signIn: !!providers, loginMethods: providers?.loginMethods() ?? [], speech: !!speech, platform: process.platform }; },
  open: (view, name) => (['panel', 'settings', 'peek', 'firstrun', 'history'].includes(name) ? (open(name), true) : false),
  close: (view) => { windows.get(view)?.hide(); return true; },
  // The pill drags itself: its page sends the new top-left corner (a click and a drag both reach the page).
  drag: (view, x, y) => (view === 'pill' && Number.isSafeInteger(x) && Number.isSafeInteger(y) && Math.abs(x) < 1e5 && Math.abs(y) < 1e5 ? (windows.get('pill')?.setPosition(x, y), true) : { error: 'Unknown call.' }),
  // The quit button of the panel: the same as Quit in the tray menu.
  quit: (view) => (view === 'panel' ? (app.quit(), true) : { error: 'Unknown call.' }),
  show: (view, on) => {
    const win = windows.get(view);
    if (win && view === 'popups' && on) fitPopups();
    if (win && (view === 'popups' || isCursor(view))) on ? win.showInactive() : win.hide();
    return true;
  },
  // The panel page asks for the height of its card; the window keeps its bottom edge on the pill.
  resize: (view, height) => (view === 'panel' && Number.isFinite(height) && height >= 100 && height <= 4000 ? (sizePanel(Math.round(height)), true) : { error: 'Unknown call.' }),
  loginStatus: (view, provider) => {
    if (!PROVIDERS.includes(provider)) return { error: 'Unknown provider.' };
    return providers ? providers.loginStatus(provider) : notYet('Sign in');
  },
  login: async (view, provider, opts) => {
    if (!PROVIDERS.includes(provider) || !opts || !['subscription', 'apiKey'].includes(opts.method)
      || (isCompat(provider) && opts.method !== 'apiKey')) return { error: 'Choose a provider and a way to sign in.' };
    // SPEC.md `login`: the key is one word of 8 to 400 characters.
    if (opts.method === 'apiKey' && (typeof opts.apiKey !== 'string' || !/^\S{8,400}$/.test(opts.apiKey))) return { error: 'The key is not valid. Paste the whole key.' };
    if (!providers) return notYet('Sign in');
    if (signing.has(provider)) return { error: 'A sign-in already runs. Finish it in your browser.' };
    signing.add(provider);
    try {
      const { shell } = await import('electron');
      await providers.login(provider, { method: opts.method, apiKey: opts.method === 'apiKey' ? opts.apiKey : undefined,
        onUrl: (url) => /^https:\/\//.test(url) && shell.openExternal(url) });
    } finally { signing.delete(provider); }
    return providers.loginStatus(provider);
  },
  // Removes the stored key of a provider of the Pilot loop. Claude and Codex keep their own CLI sign-in.
  logout: async (view, provider) => {
    if (!isCompat(provider)) return { error: 'Unknown provider.' };
    if (!providers) return notYet('Sign in');
    await providers.logout(provider);
    return providers.loginStatus(provider);
  },
  // The page where the user makes a key. The page sends only the id; the address comes from the catalog.
  openKeyPage: async (view, provider) => {
    const url = byId(provider)?.keyUrl;
    if (typeof provider !== 'string' || !url || !url.startsWith('https://')) return { error: 'Unknown provider.' };
    const { shell } = await import('electron');
    await shell.openExternal(url);
    return true;
  },
  // The agent binary of the chosen provider downloads once; progress comes as { ev: 'agent_download' } events.
  ensureAgent: async (view, provider) => {
    if (!PROVIDERS.includes(provider)) return { error: 'Unknown provider.' };
    if (!providers) return notYet('Sign in');
    await providers.ensureAgent(provider);
    return true;
  },
  // No provider: the speech models. A provider: its models through the daemon's `models` command (the key stays there).
  models: async (view, provider) => {
    if (provider === undefined) return speech ? speech.models.list() : notYet('The speech model download');
    if (!PROVIDERS.includes(provider)) return { error: 'Unknown provider.' };
    await ready;
    if (!bridge) return notYet('The model list');
    const r = await bridge.request({ cmd: 'models', provider }, (ev) => ev.ev === 'models' && ev.provider === provider, MODELS_MS);
    if (r.error && !r.ev) return r;
    return { models: r.models, ...(r.error && { error: r.error }) };
  },
  ensureModel: (view, id) => {
    if (!speech) return notYet('The speech model download');
    if (typeof id !== 'string' || id.length > 80) return { error: 'Unknown model.' };
    return speech.models.ensure(id).then(() => speech.models.list());
  },
  // The voice rows of the settings: the daemon's commands (src/main.js modelCommand) run them, with its checks. A sample
  // takes the slot of the voice reply, so a second sample stops the first: one sound at a time.
  removeModel: (view, id) => modelCall('removeModel', id),
  sampleVoice: (view, id) => modelCall('sampleVoice', id),
  // The Pilot Cloud voices of the last settings event; none while the speech engine is local.
  cloudVoices: () => (last.settings?.values.speechEngine === 'cloud' ? (last.settings.voices ?? []).filter((v) => v.cloud) : []),
  // "Check setup": the read-only checks of src/doctor.js -> [{ id, status, text, fix, perms? }].
  doctor: async () => {
    await ready;
    if (!bridge) return notYet('Check setup');
    const r = await bridge.request({ cmd: 'doctor' }, (ev) => ev.ev === 'doctor', DOCTOR_MS);
    if (r.error) return r;
    // A download opened in place runs from a random read-only copy (App Translocation): macOS keeps no permission for it.
    if (process.platform === 'darwin' && process.execPath.includes('/AppTranslocation/')) {
      return [{ id: 'location', status: 'fail', text: 'Location: Pilot runs from a temporary copy of the download, so macOS does not keep its permissions.',
        fix: 'Move Pilot to Applications and open it from there.' }, ...r.checks];
    }
    return r.checks;
  },
  // The Fix of a check: "location" moves Pilot to Applications (macOS); a permission id asks the system for it (macOS
  // lists Pilot in the privacy page only after it asked) and, with openPage, opens the settings page where it is turned on.
  // -> true when granted now, { opened: true } when the page is open.
  fix: async (view, id, openPage = true) => {
    if (view !== 'settings' && view !== 'firstrun') return { error: 'Unknown call.' };
    if (id === 'location' && process.platform === 'darwin') return app.moveToApplicationsFolder();
    const p = (PERMISSIONS[process.platform] ?? []).find((x) => x.id === id);
    if (!p) return { error: 'Unknown permission.' };
    if (process.platform === 'darwin') {
      if (id === 'microphone' && systemPreferences.getMediaAccessStatus('microphone') === 'not-determined'
        && await systemPreferences.askForMediaAccess('microphone')) return true;
      if (id === 'accessibility' && systemPreferences.isTrustedAccessibilityClient(true)) return true;
      if (id === 'screen') {
        if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
        await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => null);
      }
    }
    if (!openPage) return true;
    await shell.openExternal(p.url);
    return { opened: true };
  },
  // The privacy permissions of this OS, read in this process (the app is the one macOS asks about):
  // [{ id, granted, ask }], ask: the system has not asked the user yet. [] where the OS has no such permissions.
  permissions: () => (PERMISSIONS[process.platform] ?? []).map(({ id }) => {
    const state = id === 'accessibility' ? (systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied')
      : systemPreferences.getMediaAccessStatus(id);
    return { id, granted: state === 'granted', ask: state === 'not-determined' };
  }),
  // The feed lines (after a history clear).
  feed: () => last.log,
  // The microphones of the renderer (navigator.mediaDevices) for the micDevice choices; src/audio.js checks each entry.
  mics: async (view, list) => {
    if (view !== 'pill' || !Array.isArray(list) || list.length > MICS_MAX
      || !list.every((d) => d && typeof d.id === 'string' && d.id.length <= 200 && typeof d.label === 'string' && d.label.length <= 200)) return { error: 'The microphone list is not valid.' };
    await ready;
    if (!daemon) return notYet('The microphone choice');
    daemon.mics(list.map(({ id, label }) => ({ id, label })));
    return true;
  },
  firstRunDone: () => { prefs.set('firstRunDone', true); windows.get('firstrun')?.close(); open('pill'); return true; },
};

function wire() {
  ipcMain.handle('app', async (e, name, ...args) => {
    const view = viewOf(e.sender);
    if (!view || !Object.hasOwn(CALLS, name)) return { error: 'Unknown call.' };
    try { return await CALLS[name](view, ...args); } catch (err) { return { error: err?.message || 'The call failed.' }; }
  });
  ipcMain.on('cmd', (e, msg) => { if (viewOf(e.sender)) bridge?.send(msg); });
  // Microphone frames from the pill: 16 kHz mono Int16, FRAME samples each.
  ipcMain.on('mic', (e, buf) => {
    if (viewOf(e.sender) !== 'pill' || !last.state?.listening || !daemon) return;
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : ArrayBuffer.isView(buf) ? buf : null;
    if (!bytes || bytes.byteLength !== FRAME * 2) return;
    daemon.feed(new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  });
}

// Secure defaults for every web contents: no new windows, no navigation, only the microphone as a permission.
function lockDown() {
  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
  });
  const ours = (url) => typeof url === 'string' && url.startsWith(UI);
  session.defaultSession.setPermissionRequestHandler((wc, perm, done, details) =>
    done(perm === 'media' && ours(wc.getURL()) && (details.mediaTypes ?? []).every((t) => t === 'audio')));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'media' && ours(wc?.getURL()));
  // Export of the settings window: only its own settings file (a blob of the page) downloads, to the Downloads folder
  // under a free name. Every other download stops.
  session.defaultSession.on('will-download', (e, item, wc) => {
    if (!wc || viewOf(wc) !== 'settings' || !item.getURL().startsWith('blob:') || item.getFilename() !== EXPORT_NAME || item.getTotalBytes() > EXPORT_MAX) return e.preventDefault();
    let file;
    try { file = freeName(app.getPath('downloads'), EXPORT_NAME); } catch (err) {
      e.preventDefault();
      return wc.send('ev', { ev: 'error', source: 'settings', message: ui.t('settings.exportFailed', { error: err.message }) });
    }
    item.setSavePath(file);
    item.once('done', (_e, result) => {
      if (wc.isDestroyed()) return;
      wc.send('ev', result === 'completed' ? { ev: 'exported', path: file } : { ev: 'error', source: 'settings', message: ui.t('settings.exportFailed', { error: result }) });
    });
  });
  // Peek frames: only the last frame file that the core announced.
  protocol.handle('pilot-peek', () => (last.peek ? net.fetch(pathToFileURL(last.peek).href) : new Response(null, { status: 404 })));
}

// A file name in dir that does not exist yet: pilot-settings.json, pilot-settings-2.json, ...
const EXPORT_NAME = 'pilot-settings.json', EXPORT_MAX = 64 * 1024;
function freeName(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const { name: base, ext } = path.parse(name);
  for (let n = 1; n < 1000; n++) {
    const file = path.join(dir, n === 1 ? name : `${base}-${n}${ext}`);
    if (!fs.existsSync(file)) return file;
  }
  throw new Error('The Downloads folder has too many settings files.');
}

// The optional core modules of other parts; the app runs without them.
async function optional(rel) {
  const url = new URL(rel, import.meta.url);
  try { return await import(url.href); } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(fileURLToPath(url))) return null;
    throw e;
  }
}

async function start() {
  const [providersMod, speechMod, platformMod] = await Promise.all(['../src/providers/index.js', '../src/speech/index.js', '../src/platform/index.js'].map(optional));
  const settingsFile = path.join(data, 'config.json');
  // The provider keys sit beside the settings, encrypted by the OS key store when it has one (SPEC.md "Provider keys").
  useKeysFile(path.join(data, 'keys.json'));
  if (safeStorage.isEncryptionAvailable()) {
    useCipher({ encrypt: (text) => safeStorage.encryptString(text), decrypt: (buf) => safeStorage.decryptString(buf) });
  }
  const { values, warnings } = settingsStore.load(settingsFile);
  const runtime = process.env.PILOT_RUNTIME ? runtimeDir() : path.join(data, 'run');
  providers = providersMod;
  providers?.downloads.on('progress', (p) => toAll('ev', { ev: 'agent_download', ...p }));
  // One speech instance: the first-run window shows its download progress, and the daemon speaks with it.
  if (speechMod) {
    try { speech = await speechMod.createSpeech({ dir: path.join(data, 'models'), onProgress: (p) => toAll('ev', { ev: 'models', ...p }) }); }
    catch (e) { warnings.push(`Speech did not start, so voice replies are off: ${e?.message || e}`); }
  }
  daemon = await createDaemon({
    runtime, stateDir, settings: values, settingsFile, warnings, audio: null,
    // PILOT_CDP_PORTS gives a dev app its own browser ports beside a running Pilot.
    ports: instance().ports,
    // The app binds the hotkeys itself (globalShortcut); the Hyprland block of the Linux daemon is not written.
    bindsFile: null,
    provider: providersMod,
    speech: speech && { createSpeech: async () => speech, play: speechMod.play },
    // The Linux platform needs the runtime dir of this instance.
    platform: platformMod && { platform: () => platformMod.platform({ runtime, stateDir, ports: instance().ports }) },
  });
  bridge = connect(daemon.ipc, onEvent);
  // The pill can open the panel before the core connects.
  if (windows.get('panel')?.isVisible()) bridge.send({ cmd: 'warm' });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => open('panel'));
  app.on('window-all-closed', () => { /* the tray keeps the app running */ });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('before-quit', (e) => {
    if (!daemon) return;
    e.preventDefault();
    const d = daemon;
    daemon = null;
    bridge?.close();
    // The speech workers are separate processes: they end with the app, not after it.
    d.close().finally(() => { speech?.close(); app.exit(0); });
  });
  app.whenReady().then(async () => {
    lockDown();
    wire();
    uiLanguage();
    if (await offerMove()) return;
    tray = new Tray(trayIcon());
    tray.on('click', () => open('panel'));
    startUpdates();
    trayMenu();
    const firstRun = !prefs.get('firstRunDone');
    open(firstRun ? 'firstrun' : 'pill');
    // Loading the core blocks this thread for about a second, so it starts after the pill has drawn (at most 2 s later).
    ready = (firstRun ? Promise.resolve() : Promise.race([new Promise((r) => { pillUp = r; }), new Promise((r) => setTimeout(r, 2000))])).then(start);
    await ready;
    bench('core');
  }).catch((e) => {
    console.error('pilot: could not start:', e?.stack || e);
    app.exit(1);
  });
}
