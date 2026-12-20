// OS helpers of the native desk (Windows and macOS) that nut-js does not cover: the focused app, the privacy
// permissions, and a listen-only watch of the user's own mouse and keyboard (the user wins: the user's input stops the agent).
// Every helper is a fixed script run by execFile/spawn with an argument array; no user text ever enters a script.
// Ported from freefall act/interrupt.py, act/interrupt_win.py (low-level hooks, LLKHF_INJECTED filter),
// app/.../InputTap.swift, InjectedInput.swift (own input counts as ours for a short grace) and the permission panes of
// app/.../AppState.swift (PermissionsModel.open).
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { run } from '../desk.js';

const PANE = 'x-apple.systempreferences:com.apple.preference.security?';
// Each permission: what it is for, and the exact System Settings page that turns it on.
export const PERMISSIONS = {
  darwin: [
    { id: 'accessibility', name: 'Accessibility', why: 'use the mouse and keyboard for you', url: `${PANE}Privacy_Accessibility` },
    { id: 'screen', name: 'Screen Recording', why: 'see your screen', url: `${PANE}Privacy_ScreenCapture` },
    { id: 'microphone', name: 'Microphone', why: 'hear you', url: `${PANE}Privacy_Microphone` },
  ],
  win32: [{ id: 'microphone', name: 'Microphone', why: 'hear you', url: 'ms-settings:privacy-microphone' }],
};
export const AUTOMATION_URL = `${PANE}Privacy_Automation`;

// One JSON line: [Accessibility, Screen Recording, microphone status 0 not asked, 1 restricted, 2 denied, 3 allowed].
// JXA has no bridge for CGPreflightScreenCaptureAccess or AVCaptureDevice (both undefined on macOS 26, so the whole
// line threw and every permission read as off): the function is bound by its C type, the class loaded by name ("soun"
// is AVMediaTypeAudio) and its status made a number (JXA gives it as a string).
export const MAC_SCREEN = 'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);';
const MAC_PERMS = `ObjC.import("ApplicationServices"); ${MAC_SCREEN}`
  + ' $.NSBundle.bundleWithPath("/System/Library/Frameworks/AVFoundation.framework").load;'
  + ' JSON.stringify([$.AXIsProcessTrusted(), $.CGPreflightScreenCaptureAccess(), Number($.NSClassFromString("AVCaptureDevice").authorizationStatusForMediaType("soun"))])';

// Frontmost app by NSWorkspace (no permission needed); its window title from the window list (empty without Screen
// Recording). One JSON line, or null.
const MAC_FOCUS = 'ObjC.import("AppKit"); ObjC.import("CoreGraphics"); (() => {'
  + ' const a = $.NSWorkspace.sharedWorkspace.frontmostApplication;'
  + ' if (!a || !a.processIdentifier) return "null";'
  + ' const pid = a.processIdentifier;'
  + ' const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];'
  + ' const w = list.find((x) => x.kCGWindowOwnerPID === pid && x.kCGWindowLayer === 0);'
  + ' return JSON.stringify({ app: ObjC.unwrap(a.localizedName) || "", title: (w && w.kCGWindowName) || "" }); })()';

// "true" when the clipboard holds more than plain text (an image, HTML, RTF, files): that content cannot be put back
// after a paste, so Pilot leaves the clipboard alone.
const MAC_CLIP = 'ObjC.import("AppKit"); (() => { const text = ["public.utf8-plain-text", "public.utf16-external-plain-text",'
  + ' "public.utf16-plain-text", "public.plain-text", "NSStringPboardType", "com.apple.traditional-mac-plain-text"];'
  + ' const t = ObjC.deepUnwrap($.NSPasteboard.generalPasteboard.types) || []; return JSON.stringify(t.some((x) => !text.includes(x))); })()';

// Listen-only: a line "i" each time the HID idle time of any input event drops (new input). It cannot tell posted
// events from the user's, so InputWatch drops lines while Pilot posts (InjectedInput grace).
const MAC_WATCH = 'ObjC.import("CoreGraphics"); ObjC.import("Foundation");'
  + ' const out = $.NSFileHandle.fileHandleWithStandardOutput; const line = $("i\\n").dataUsingEncoding($.NSUTF8StringEncoding);'
  + ' let prev = $.CGEventSourceSecondsSinceLastEventType(1, 0xFFFFFFFF);'
  + ' while (true) { delay(0.05); const s = $.CGEventSourceSecondsSinceLastEventType(1, 0xFFFFFFFF); if (s < prev) out.writeData(line); prev = s; }';

// "Free" click, macOS: a left click posted to the process under the point (CGEventPostToPid), so the visible pointer stays where
// the user has it. It goes only when the topmost window under the point belongs to the frontmost app; else the answer is
// {ok:false} and the caller borrows the pointer. argv: x, y in global points (top-left origin).
const MAC_POST = 'ObjC.import("AppKit"); ObjC.import("CoreGraphics"); function run(argv) {'
  + ' const x = Number(argv[0]), y = Number(argv[1]); const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;'
  + ' if (!front || !(x === x) || !(y === y)) return JSON.stringify({ ok: false });'
  + ' const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];'
  + ' const w = list.find((v) => v.kCGWindowLayer === 0 && v.kCGWindowBounds && x >= v.kCGWindowBounds.X && x < v.kCGWindowBounds.X + v.kCGWindowBounds.Width'
  + ' && y >= v.kCGWindowBounds.Y && y < v.kCGWindowBounds.Y + v.kCGWindowBounds.Height);'
  + ' if (!w || w.kCGWindowOwnerPID !== front.processIdentifier) return JSON.stringify({ ok: false });'
  + ' for (const t of [1, 2]) $.CGEventPostToPid(front.processIdentifier, $.CGEventCreateMouseEvent(null, t, $.CGPointMake(x, y), 0));'
  + ' return JSON.stringify({ ok: true }); }';

// Windows: one PowerShell process, commands on stdin ("f" focused window, "c" clipboard check, "w1"/"w0" watch on/off,
// "p x y" a posted click). Replies "f <json>", "c 1" (more than plain text, or the clipboard is busy) or "c 0", "p 1" or "p 0",
// and "i k" or "i m" for the user's key or mouse input. Low-level hooks see the injected flag, so Pilot's own SendInput never
// counts. JSON is ASCII only (\u escapes), so the console code page cannot break it.
const WIN_CS = String.raw`
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class PilotWin {
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr h; public uint m; public IntPtr w; public IntPtr l; public uint t; public int x; public int y; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr mod, uint tid);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int c, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint tid, uint msg, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  [StructLayout(LayoutKind.Sequential)] struct PT { public int x; public int y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref PT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr h);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint f);
  static readonly HookProc kp = Key, mp = Mouse;
  static uint tid; static Thread loop; static long lastK, lastM; static readonly object outLock = new object();
  static string Q(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s) { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < 32 || c > 126) b.AppendFormat("\\u{0:x4}", (int)c); else b.Append(c); }
    return b.Append('"').ToString();
  }
  public static string Focused() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "null";
    var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512);
    uint pid; GetWindowThreadProcessId(h, out pid);
    string app = ""; try { app = Process.GetProcessById((int)pid).ProcessName; } catch {}
    return "{\"app\":" + Q(app) + ",\"title\":" + Q(sb.ToString()) + "}";
  }
  // Plain text formats: CF_TEXT 1, CF_OEMTEXT 7, CF_UNICODETEXT 13, CF_LOCALE 16.
  public static string Rich() {
    if (!OpenClipboard(IntPtr.Zero)) return "1";
    try { for (uint f = EnumClipboardFormats(0); f != 0; f = EnumClipboardFormats(f)) if (f != 1 && f != 7 && f != 13 && f != 16) return "1"; return "0"; }
    finally { CloseClipboard(); }
  }
  // Physical pixels for every call that takes a point.
  public static void Aware() { try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {} }
  // Classic Win32 controls take WM_LBUTTONDOWN and WM_LBUTTONUP from any process, with no pointer and no focus. Other windows
  // (browsers, Electron, UWP) read the real input, so they get "0" and the caller borrows the pointer.
  static readonly string[] Classic = { "Button", "Edit", "Static", "ListBox", "ComboBox", "ComboLBox", "SysListView32", "SysTreeView32", "SysTabControl32", "ToolbarWindow32", "msctls_trackbar32", "ScrollBar", "#32770" };
  public static string PostClick(int x, int y) {
    IntPtr h = WindowFromPoint(new PT { x = x, y = y });
    if (h == IntPtr.Zero) return "0";
    var sb = new StringBuilder(256); GetClassNameW(h, sb, 256);
    if (Array.IndexOf(Classic, sb.ToString()) < 0) return "0";
    PT c = new PT { x = x, y = y };
    if (!ScreenToClient(h, ref c)) return "0";
    IntPtr l = (IntPtr)(((c.y & 0xFFFF) << 16) | (c.x & 0xFFFF));
    PostMessage(h, 0x201, (IntPtr)1, l); PostMessage(h, 0x202, IntPtr.Zero, l);
    return "1";
  }
  public static void Say(string s) { lock (outLock) { Console.Out.Write(s + "\n"); Console.Out.Flush(); } }
  static void Seen(ref long last, string kind) { long now = Environment.TickCount; if (now - last > 100) { last = now; Say("i " + kind); } }
  static IntPtr Key(int code, IntPtr w, IntPtr l) {
    int m = (int)w;
    if (code >= 0 && (m == 0x100 || m == 0x104) && (Marshal.ReadInt32(l, 8) & 0x10) == 0) Seen(ref lastK, "k");
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static IntPtr Mouse(int code, IntPtr w, IntPtr l) {
    int m = (int)w;
    if (code >= 0 && (m == 0x200 || m == 0x201 || m == 0x204 || m == 0x207 || m == 0x20A) && (Marshal.ReadInt32(l, 12) & 0x01) == 0) Seen(ref lastM, "m");
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  public static void Watch(bool on) {
    if (on && loop == null) {
      var ready = new ManualResetEvent(false);
      loop = new Thread(() => {
        tid = GetCurrentThreadId();
        IntPtr mod = GetModuleHandle(null);
        IntPtr kh = SetWindowsHookEx(13, kp, mod, 0), mh = SetWindowsHookEx(14, mp, mod, 0);
        ready.Set();
        MSG msg; while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {}
        UnhookWindowsHookEx(kh); UnhookWindowsHookEx(mh);
      });
      loop.IsBackground = true; loop.Start(); ready.WaitOne();
    } else if (!on && loop != null) {
      PostThreadMessage(tid, 0x12, IntPtr.Zero, IntPtr.Zero); loop.Join(); loop = null;
    }
  }
}`;
const WIN_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${WIN_CS}
'@
[PilotWin]::Aware()
while ($null -ne ($l = [Console]::In.ReadLine())) {
  if ($l -match '^p (-?\d{1,6}) (-?\d{1,6})$') { [PilotWin]::Say('p ' + [PilotWin]::PostClick([int]$Matches[1], [int]$Matches[2])) }
  elseif ($l -eq 'f') { [PilotWin]::Say('f ' + [PilotWin]::Focused()) }
  elseif ($l -eq 'c') { [PilotWin]::Say('c ' + [PilotWin]::Rich()) }
  elseif ($l -eq 'w1') { [PilotWin]::Watch($true) }
  elseif ($l -eq 'w0') { [PilotWin]::Watch($false) }
}`;
// -EncodedCommand (UTF-16LE base64): no quoting of the script by the Windows command line.
export const WIN_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')];
export const MAC_ARGS = { perms: ['-l', 'JavaScript', '-e', MAC_PERMS], focus: ['-l', 'JavaScript', '-e', MAC_FOCUS], watch: ['-l', 'JavaScript', '-e', MAC_WATCH],
  clip: ['-l', 'JavaScript', '-e', MAC_CLIP], post: ['-l', 'JavaScript', '-e', MAC_POST] };

// Input that arrives while Pilot posts, or this long after, is Pilot's own (InjectedInput.grace).
export const GRACE_MS = 300;
// The Windows helper closes after this long with no request and no watch: no process at idle.
const IDLE_MS = 60000;
// The first Windows request also compiles the helper (Add-Type), about 1 to 2 s.
const FOCUS_TIMEOUT_MS = 8000;

// A focused app from a helper's JSON line: { app, title } with short strings, or null.
export function parseFocus(text) {
  let v;
  try { v = JSON.parse(String(text).trim()); } catch { return null; }
  if (!v || typeof v !== 'object' || typeof v.app !== 'string' || typeof v.title !== 'string') return null;
  if (!v.app && !v.title) return null;
  return { app: v.app.slice(0, 200), title: v.title.slice(0, 500) };
}

// Platform helpers. spawn and exec are injectable (tests assert the exact argv).
export class OsHelper extends EventEmitter {
  constructor({ os, spawn = nodeSpawn, exec = run, now = Date.now } = {}) {
    super();
    this.os = os;
    this.spawn = spawn;
    this.exec = exec;
    this.now = now;
    this.win = null;              // the Windows helper process
    this.waiters = { f: [], c: [], p: [] }; // requests that wait for their reply line, by command
    this.mac = null;              // the macOS watch process
    this.watching = false;
    this.posting = 0;
    this.postEnd = -Infinity;
    this.idleTimer = null;
  }

  // ---- Pilot's own input: InjectedInput.begin/end ----

  async post(fn) {
    this.posting++;
    try { return await fn(); } finally { this.posting--; this.postEnd = this.now(); }
  }

  ours() { return this.posting > 0 || this.now() - this.postEnd < GRACE_MS; }

  // ---- Windows helper process ----

  winProc() {
    if (this.win) return this.win;
    const p = this.spawn('powershell.exe', WIN_ARGS, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.win = p;
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        this.winLine(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
      if (buf.length > 65536) buf = '';
    });
    const gone = () => {
      if (this.win !== p) return;
      this.win = null;
      this.drop();
      if (this.watching) { this.watching = false; this.emit('stopped'); }
    };
    p.on('error', gone);
    p.on('exit', gone);
    p.stdin.on('error', () => {});
    return p;
  }

  winLine(line) {
    const q = line[1] === ' ' ? this.waiters[line[0]] : null;
    if (q) return void q.shift()?.(line.slice(2));
    if (line === 'i k' || line === 'i m') this.input(line === 'i k' ? 'keyboard' : 'mouse');
  }

  winSend(cmd) {
    this.winProc().stdin.write(`${cmd}\n`);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.watching && !this.waiters.f.length && !this.waiters.c.length && !this.waiters.p.length) this.close(); }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  // Ask the Windows helper; resolves the reply text, or null on a timeout or a dead helper.
  // A late reply still belongs to its waiter (it stays in the queue), so replies never shift to the next request.
  ask(cmd, key = cmd) {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), FOCUS_TIMEOUT_MS);
      const done = (v) => { clearTimeout(t); resolve(v); };
      this.waiters[key].push(done);
      try { this.winSend(cmd); } catch { done(null); }
    });
  }

  drop() {
    for (const q of Object.values(this.waiters)) for (const w of q.splice(0)) w(null);
  }

  // ---- the API of the native desk ----

  // { app, title } of the window that has the keyboard focus, or null when none is known.
  async focusedApp() {
    if (this.os === 'darwin') {
      const out = await this.exec('osascript', MAC_ARGS.focus, { timeout: FOCUS_TIMEOUT_MS }).catch(() => null);
      return out === null ? null : parseFocus(out);
    }
    const out = await this.ask('f');
    return out === null ? null : parseFocus(out);
  }

  // true when the clipboard holds more than plain text, or when that is not known (then it must stay untouched).
  async clipboardRich() {
    if (this.os === 'darwin') return String(await this.exec('osascript', MAC_ARGS.clip, { timeout: 5000 }).catch(() => '')).trim() !== 'false';
    return (await this.ask('c')) !== '0';
  }

  // A left click at x,y (global pixels) that needs no pointer: Windows posts the mouse messages to a classic control, macOS posts
  // the events to the frontmost app when its window is under the point. true when it was sent; false when this window cannot take
  // it (then the caller borrows the pointer).
  async postClick(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 99999 || Math.abs(y) > 99999) return false;
    if (this.os === 'darwin') {
      try { return JSON.parse(await this.exec('osascript', [...MAC_ARGS.post, String(x), String(y)], { timeout: 3000 })).ok === true; } catch { return false; }
    }
    return (await this.ask(`p ${x} ${y}`, 'p')) === '1';
  }

  // [{ id, name, why, url, granted, state }]: state "granted", "denied" or "ask" (macOS asks on first use).
  async permissions() {
    if (this.os === 'darwin') {
      let v = null;
      try { v = JSON.parse(await this.exec('osascript', MAC_ARGS.perms, { timeout: 5000 })); } catch { v = null; }
      const ok = Array.isArray(v) && v.length === 3;
      const states = [ok && v[0] === true ? 'granted' : 'denied', ok && v[1] === true ? 'granted' : 'denied',
        !ok ? 'denied' : v[2] === 3 ? 'granted' : v[2] === 0 ? 'ask' : 'denied'];
      return PERMISSIONS.darwin.map((p, i) => ({ ...p, granted: states[i] === 'granted', state: states[i] }));
    }
    // Windows: the device switch (HKLM), the user switch and "Let desktop apps access your microphone" (NonPackaged).
    // A missing value is the default, Allow.
    const key = 'Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';
    const values = await Promise.all([`HKLM\\${key}`, `HKCU\\${key}`, `HKCU\\${key}\\NonPackaged`].map((k) =>
      this.exec('reg', ['query', k, '/v', 'Value'], { timeout: 5000 }).then((o) => /REG_SZ\s+(\w+)/.exec(o)?.[1] ?? null, () => null)));
    const state = values.some((v) => v === 'Deny') ? 'denied' : 'granted';
    return PERMISSIONS.win32.map((p) => ({ ...p, granted: state === 'granted', state }));
  }

  // The user's own input. Pilot's own posted input (macOS cannot tell it apart) does not count.
  input(kind) {
    if (!this.watching) return;
    // Windows marks injected keys exactly; a pointer warp (SetCursorPos) may not carry the flag, so mouse lines
    // during Pilot's own input count as Pilot's there too.
    if ((this.os === 'darwin' || kind === 'mouse') && this.ours()) return;
    this.emit('input', { kind, at: this.now() });
  }

  // Listen to the user's mouse and keyboard while the agent uses the user's screen.
  watch(on) {
    if (on === this.watching) return;
    this.watching = on;
    if (this.os === 'win32') {
      if (on || this.win) this.winSend(on ? 'w1' : 'w0');
      return;
    }
    if (on) {
      const p = this.spawn('osascript', MAC_ARGS.watch, { stdio: ['ignore', 'pipe', 'ignore'] });
      this.mac = p;
      p.stdout.on('data', (d) => { for (const c of String(d)) if (c === 'i') this.input('input'); });
      const gone = () => {
        if (this.mac !== p) return;
        this.mac = null;
        if (this.watching) { this.watching = false; this.emit('stopped'); }
      };
      p.on('error', gone);
      p.on('exit', gone);
    } else {
      this.mac?.kill();
      this.mac = null;
    }
  }

  close() {
    this.watching = false;
    clearTimeout(this.idleTimer);
    this.mac?.kill();
    this.mac = null;
    const p = this.win;
    this.win = null;
    if (p) { p.stdin.end(); p.kill(); }
    this.drop();
  }
}
