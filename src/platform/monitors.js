// Monitors of Windows and macOS: the list in desktop pixels (the global space of the mouse) and a capture of one rectangle.
// Windows: System.Windows.Forms.Screen and CopyFromScreen through src/platform/scripts/monitors-win.ps1 (physical pixels, the
// DPI of each monitor). macOS: NSScreen through osascript (points, Retina scale) and `screencapture -R` with `sips`.
// Every program runs by execFile with an argument array; the numbers are checked here and go to the script as data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('./scripts/', import.meta.url));
const MAX_MONITORS = 16;
const LIMIT = 100000;

// JXA: one JSON array. NSScreen frames have their origin at the bottom left of the main screen; the mouse space has it at
// the top left, so y = mainHeight - (originY + height). screens[0] is the main screen (the one with the menu bar).
export const MAC_MONITORS = 'ObjC.import("AppKit"); (() => { const s = $.NSScreen.screens; const n = Number(s.count);'
  + ' const top = s.objectAtIndex(0).frame.size.height; const out = [];'
  + ' for (let i = 0; i < n; i++) { const sc = s.objectAtIndex(i); const f = sc.frame; let name = "";'
  + ' try { name = String(ObjC.unwrap(sc.localizedName) || ""); } catch (e) { name = ""; }'
  + ' out.push({ name, x: f.origin.x, y: top - (f.origin.y + f.size.height), w: f.size.width, h: f.size.height,'
  + ' scale: Number(sc.backingScaleFactor), primary: i === 0 }); }'
  + ' return JSON.stringify(out); })()';

const int = (v) => Number.isFinite(v) && Math.abs(v) <= LIMIT;

// A script reply (a JSON array, or { ok, monitors } from Windows) -> [{ name, x, y, w, h, scale, primary }] in native
// pixels, or null when it is not a valid list. Names keep letters, digits and . : + - and spaces; a name that repeats gets a number.
export function parseMonitors(text) {
  let v;
  try { v = JSON.parse(String(text).trim()); } catch { return null; }
  if (v && !Array.isArray(v) && v.ok === true) v = v.monitors;
  if (!Array.isArray(v) || !v.length || v.length > MAX_MONITORS) return null;
  const seen = new Map(), out = [];
  for (const m of v) {
    if (!m || ![m.x, m.y, m.w, m.h].every(int) || m.w <= 0 || m.h <= 0 || m.w > 20000 || m.h > 20000) return null;
    let name = String(m.name ?? '').replace(/[^\w.:+ -]/g, '-').trim().slice(0, 50) || `Display ${out.length + 1}`;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    if (n > 1) name = `${name} ${n}`;
    const scale = Number.isFinite(m.scale) && m.scale >= 0.5 && m.scale <= 8 ? m.scale : 1;
    out.push({ name, x: Math.round(m.x), y: Math.round(m.y), w: Math.round(m.w), h: Math.round(m.h), scale, primary: m.primary === true });
  }
  if (!out.some((m) => m.primary)) out[0].primary = true;
  return out;
}

function winArgv(op, args) {
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${SCRIPTS}monitors-win.ps1`,
    op, Buffer.from(JSON.stringify(args ?? {}), 'utf8').toString('base64')]];
}

// The monitors now, or null when the OS gives no list (the caller then uses the one screen of nut-js).
export async function readMonitors(os_, exec) {
  try {
    if (os_ === 'win32') {
      const [cmd, argv] = winArgv('list');
      return parseMonitors(await exec(cmd, argv, { timeout: 10000 }));
    }
    return parseMonitors(await exec('osascript', ['-l', 'JavaScript', '-e', MAC_MONITORS], { timeout: 8000 }));
  } catch {
    return null;
  }
}

// A JPEG of one rectangle of the desktop (native pixels: x, y, w, h), shrunk to outW x outH. Returns a Buffer.
// The picture goes through a file in a private temporary folder, which is removed after the read.
export async function captureRect(os_, exec, rect, { outW, outH, quality = 80 }) {
  const n = [rect.x, rect.y, rect.w, rect.h, outW, outH];
  if (!n.every(int) || rect.w <= 0 || rect.h <= 0 || outW <= 0 || outH <= 0) throw new Error('Bad capture rectangle.');
  const q = Math.max(1, Math.min(100, Math.round(quality)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-cap-'));
  const file = path.join(dir, 'shot.jpg');
  try {
    if (os_ === 'win32') {
      const [cmd, argv] = winArgv('grab', { x: rect.x, y: rect.y, w: rect.w, h: rect.h, outW, outH, quality: q, file });
      const r = JSON.parse(String(await exec(cmd, argv, { timeout: 15000 })).trim());
      if (r?.ok !== true) throw new Error(String(r?.error ?? 'The capture failed.').slice(0, 200));
    } else {
      await exec('screencapture', ['-x', '-t', 'jpg', '-R', `${rect.x},${rect.y},${rect.w},${rect.h}`, file], { timeout: 15000 });
      await exec('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(q), '--resampleHeightWidth', String(outH), String(outW), file], { timeout: 15000 });
    }
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
