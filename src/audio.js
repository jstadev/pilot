// Mic choice: the input devices of this computer and the capture command for the chosen one.
// Linux: the PulseAudio or PipeWire sources (pactl), and pw-record --target. Windows and macOS: the Electron renderer
// captures the mic (push mode), so the app gives its OS list (navigator.mediaDevices) through remember().
// The choice follows freefall (MIT) MicrophoneChoice: the system default, or one device by its id.
import { execFile } from 'node:child_process';
import { CAPTURE } from './voice.js';

export const DEFAULT = 'default';
// A device id: a PipeWire node name (alsa_input.pci-0000_00_1f.3.analog-stereo) or a browser deviceId (64 hex). It
// never starts with "-", so it cannot be read as an option of the capture command.
const ID = /^[A-Za-z0-9][\w.:@+-]{0,199}$/;
const LABEL_MAX = 120, LIST_MAX = 64;

export const validId = (v) => v === DEFAULT || (typeof v === 'string' && ID.test(v));
// The settings check: the canonical value or null.
export const checkMic = (v) => (validId(v) ? v : null);

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out)));
});

// One entry -> { id, label } or null. Monitors of outputs are not microphones.
function entry(id, label) {
  if (typeof id !== 'string' || !ID.test(id) || /\.monitor$/.test(id)) return null;
  const text = typeof label === 'string' && label.trim() ? label : id;
  return { id, label: text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, LABEL_MAX) };
}

// `pactl --format=json list sources` -> [{ id, label }]. Bad text -> [].
export function parsePactlJson(text) {
  let list;
  try { list = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.filter((s) => s && typeof s === 'object' && s.monitor_of_sink == null).map((s) => entry(s.name, s.description)).filter(Boolean).slice(0, LIST_MAX);
}
// `pactl list short sources` (pactl before 16 has no JSON) -> [{ id, label }].
export function parsePactlShort(text) {
  return String(text).split('\n').map((l) => entry(l.split('\t')[1], null)).filter(Boolean).slice(0, LIST_MAX);
}

// The microphones of this computer: [{ id, label }], or null when the system cannot list them (no pactl; Windows and
// macOS before the app gave its list).
let known = null;
export async function listMics({ os = process.platform, exec = run } = {}) {
  if (os !== 'linux') return known;
  try { return (known = parsePactlJson(await exec('pactl', ['--format=json', 'list', 'sources']))); } catch { /* older pactl */ }
  try { return (known = parsePactlShort(await exec('pactl', ['list', 'short', 'sources']))); } catch { return null; }
}

// The app's own list (Windows and macOS: the renderer's audioinput devices). Bad entries are left out.
export function remember(list) {
  if (!Array.isArray(list)) return known;
  known = list.slice(0, LIST_MAX).map((d) => entry(d?.id, d?.label)).filter(Boolean);
  return known;
}

// The choices of the micDevice setting: the system default, every known device, and the set one when it is not
// connected now (so a UI still shows it).
export function micChoices(current = DEFAULT) {
  const out = [[DEFAULT, 'System default'], ...(known ?? []).map((d) => [d.id, d.label])];
  if (validId(current) && !out.some(([id]) => id === current)) out.push([current, `${current} (not connected)`]);
  return out;
}

// The capture command for the chosen device. A custom audioCmd of the config file wins, as before.
export function captureCommand(device = DEFAULT, audioCmd = null) {
  if (audioCmd) return audioCmd;
  if (device === DEFAULT || !validId(device)) return CAPTURE;
  return [CAPTURE[0], `--target=${device}`, ...CAPTURE.slice(1)];
}
