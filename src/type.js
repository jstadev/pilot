// Dictate mode: types text into the user's focused window. Linux: wtype. The display comes from the systemd user session
// (desk.js userSession), never from this process: the daemon may run beside Claude's own sway desktop.
// The text goes as one argv after `--`, no shell. Windows and macOS pass their own writer (src/platform).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { keyArgs, userSession, utf8Lang, WTYPE_END, WTYPE_WAIT } from './desk.js';

const run = promisify(execFile);
const MAX = 8000;

// A part after an earlier part (`space`) gets one space before it, unless it starts with punctuation.
export function spaced(text, space) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return space && clean && !/^[.,;:!?…)\]}»]/.test(clean) ? ' ' + clean : clean;
}

async function wtypeRun(args) {
  const { WAYLAND_DISPLAY, XDG_RUNTIME_DIR } = await userSession();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: utf8Lang(), LC_ALL: utf8Lang(), WAYLAND_DISPLAY, XDG_RUNTIME_DIR };
  await run('wtype', [...WTYPE_WAIT, ...args], { timeout: 30000, env });
}
const wtype = (out) => wtypeRun(['--', out]);

// write(text) puts the text into the focused window; default wtype. Without `space` the text goes as given: dictation
// (src/dictation.js) sets its own spacing and new lines.
export async function typeText(text, { space = false, write = wtype } = {}) {
  const out = space ? spaced(text, true) : String(text);
  if (!out.trim()) return '';
  if (out.length > MAX) throw new Error('The text is too long to type.');
  // One retry: typing can fail while the focus changes (a click on the widget, a window that opens).
  for (let i = 0; ; i++) {
    try {
      await write(out);
      break;
    } catch (e) {
      if (i < 1) { await new Promise((r) => setTimeout(r, 200)); continue; }
      const why = String(e.stderr || e.message || '').trim().split('\n')[0].slice(0, 160);
      throw new Error(`Typing into your window failed${why ? `: ${why}` : '.'}`);
    }
  }
  return out;
}

// Keys into the focused window, e.g. ['BackSpace', 'BackSpace'] or ['shift+Return'] (dictation edits). Linux: one wtype
// run. Each combo is checked by keyArgs; at most MAX keys.
export async function pressKeys(combos, { press = (args) => wtypeRun(args) } = {}) {
  if (!Array.isArray(combos) || !combos.length || combos.length > MAX) throw new Error('Pilot can press 1 to 8000 keys at a time.');
  const args = [...combos.flatMap((c) => keyArgs(c)), ...WTYPE_END];
  try { await press(args); } catch (e) {
    const why = String(e.stderr || e.message || '').trim().split('\n')[0].slice(0, 160);
    throw new Error(`Pressing keys in your window failed${why ? `: ${why}` : '.'}`);
  }
}
