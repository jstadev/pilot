// Pilot doctor: one read-only check per part Pilot needs, each with the fix in plain words. It changes nothing: no
// download, no sign-in, no setting. Also the failure reasons: an agent error becomes its cause and the next step.
// Ported from freefall (MIT) cli.py (doctor_fixes: one fix per finding) and server/session.py (failure_message).
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { listMics } from './audio.js';
import { byId, isCompat } from './providers/catalog.js';
import { getKey, listModels, startHint } from './providers/keys.js';

const STEP_MS = 6000;
const FREE_LOW = 1024 ** 3, FREE_MIN = 300 * 1024 ** 2;
// Where each provider's agent talks to. Any HTTP answer counts as reachable: no key is sent.
const HOSTS = { claude: 'https://api.anthropic.com', codex: 'https://chatgpt.com' };
const NAMES = { claude: 'Claude', codex: 'ChatGPT' };
const nameOf = (id) => NAMES[id] ?? byId(id)?.name ?? id;
const MODELS_MS = 5000;

const ok = (id, text) => ({ id, status: 'ok', text, fix: null });
const warn = (id, text, fix) => ({ id, status: 'warn', text, fix });
const bad = (id, text, fix) => ({ id, status: 'fail', text, fix });

const within = (promise, ms = STEP_MS) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error('no answer in time')), ms).unref())]);
// Where the user turns a permission on, in words (the app's Fix opens the page itself).
const pane = (os, name) => (os === 'darwin' ? `System Settings, Privacy & Security, ${name}` : `Settings, Privacy & security, ${name}`);
// A program on PATH: `which` on Linux and macOS (no shell, fixed argv).
const onPath = (name) => new Promise((resolve) => execFile('which', [name], { timeout: 3000 }, (e) => resolve(!e)));

async function mic({ os, values, desk, mics }) {
  if (os === 'linux') {
    const list = await mics({ os });
    if (list === null) return bad('mic', 'Microphone: the sound system does not answer (pactl failed).', 'Install pipewire-pulse (or pulseaudio-utils), then log in again.');
    if (!list.length) return bad('mic', 'Microphone: no input device found.', 'Connect a microphone, or turn it on in the sound settings.');
    if (values.micDevice !== 'default' && !list.some((d) => d.id === values.micDevice)) {
      return bad('mic', 'Microphone: the chosen microphone is not connected.', 'Connect it, or set Microphone to System default in Settings.');
    }
    return ok('mic', `Microphone: ${list.length} input${list.length === 1 ? '' : 's'} found.`);
  }
  const perms = typeof desk?.permissions === 'function' ? await desk.permissions() : [];
  const p = perms.find((x) => x.id === 'microphone');
  if (p?.state === 'ask') return { ...warn('mic', 'Microphone: Pilot has not asked for access yet.', 'Allow Pilot when the system asks for the microphone.'), perms: ['microphone'] };
  if (p && !p.granted) return { ...bad('mic', 'Microphone: access is off for Pilot.', `Push Fix, then turn on Pilot in ${pane(os, 'Microphone')}.`), perms: ['microphone'] };
  return ok('mic', 'Microphone: access is on.');
}

async function models({ values, speech }) {
  if (values.speechEngine === 'cloud') return ok('models', 'Speech models: not needed, the speech engine is Pilot Cloud.');
  if (!speech?.models?.list) return bad('models', 'Speech models: the speech part did not load.', 'Reinstall Pilot. Run pilot doctor again after.');
  const list = speech.models.list();
  const has = (kind) => list.some((m) => m.kind === kind && m.installed);
  if (!has('stt')) return bad('models', 'Speech models: no speech-to-text model is installed.', 'Open Settings, Speech, and download a speech model.');
  // A chosen model that is missing fails every listen (recognizer.js never downloads on a listen).
  const chosen = values.sttModel !== 'auto' && list.find((m) => m.kind === 'stt' && m.id === values.sttModel);
  if (chosen && !chosen.installed) return bad('models', `Speech models: the chosen model ${chosen.name ?? chosen.id} is not installed.`, 'Open Settings, Speech, and download it, or set Speech model to Automatic.');
  if (!has('vad')) return warn('models', 'Speech models: the voice detector is not installed.', 'Open Settings, Speech, and download the voice detector.');
  return ok('models', `Speech models: ${list.filter((m) => m.installed).length} installed.`);
}

async function typing({ os, desk, which }) {
  if (os === 'linux') {
    if (await which('wtype')) return ok('typing', 'Typing: wtype is installed.');
    return bad('typing', 'Typing: wtype is missing, so dictation cannot type.', 'Install wtype (Arch: pacman -S wtype; Debian, Ubuntu: apt install wtype).');
  }
  const perms = typeof desk?.permissions === 'function' ? await desk.permissions() : [];
  const off = perms.filter((p) => p.id !== 'microphone' && !p.granted);
  const names = off.map((p) => p.name).join(' and ');
  if (off.length) return { ...bad('typing', `Typing: ${names} ${off.length === 1 ? 'is' : 'are'} off for Pilot.`, `Push Fix, then turn on Pilot in ${pane(os, names)}.${off.some((p) => p.id === 'screen') ? ' macOS then reopens Pilot.' : ''}`), perms: off.map((p) => p.id) };
  return ok('typing', 'Typing: Pilot may use the keyboard.');
}

async function login({ values, providers }) {
  const name = nameOf(values.provider);
  if (!providers?.loginStatus) return bad('login', 'Sign-in: the agent part did not load.', 'Reinstall Pilot.');
  const s = await providers.loginStatus(values.provider);
  if (!s?.signedIn) {
    const how = isCompat(values.provider) ? `Enter its API key in Settings, or run pilot login ${values.provider} --api-key < key.txt.`
      : `Sign in from Settings, or run pilot login ${values.provider}.`;
    return bad('login', `Sign-in: not signed in to ${name}.`, how);
  }
  if (s.method === null) return ok('login', `Sign-in: ${name} runs without an API key.`);
  return ok('login', `Sign-in: signed in to ${name} with ${s.method === 'apiKey' ? 'an API key' : 'a subscription'}.`);
}

// A provider of the Pilot agent loop: its server must list the models (GET <server>/models with the stored key) in 5 s.
async function server({ values, fetch }) {
  const id = values.provider, p = byId(id);
  if (!getKey(id) && p.key === 'required') return warn('network', `Network: ${p.name} is not checked, it has no API key yet.`, 'Enter the API key in Settings.');
  try {
    const list = await listModels(id, { values, timeoutMs: MODELS_MS, fetch });
    return ok('network', `Network: ${p.name} answers with ${list.length} model${list.length === 1 ? '' : 's'}.`);
  } catch (e) {
    // The fix names the way to start a local server, so the text does not say it twice.
    const hint = startHint(id);
    return bad('network', `Network: ${hint ? e.message.replace(' ' + hint, '') : e.message}`, hint ?? (p.local ? 'Start the server, and check its address in Settings.'
      : 'Check the internet connection, the server address in Settings and the API key.'));
  }
}

async function network({ values, fetch }) {
  if (isCompat(values.provider)) return server({ values, fetch });
  const url = HOSTS[values.provider], name = nameOf(values.provider);
  if (!url) return warn('network', 'Network: unknown provider.', 'Choose an agent in Settings.');
  try {
    await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(STEP_MS - 1000) });
    return ok('network', `Network: ${new URL(url).host} answers.`);
  } catch {
    return bad('network', `Network: ${name} (${new URL(url).host}) does not answer.`, 'Check the internet connection, a VPN or a firewall.');
  }
}

async function cloud({ values, fetch }) {
  if (values.speechEngine !== 'cloud') return ok('cloud', 'Pilot Cloud: not used, speech runs on this computer.');
  if (!values.cloudUrl || !values.cloudToken) return bad('cloud', 'Pilot Cloud: the address or the device token is missing, so speech does not work.', 'Add the Pilot Cloud address and device token in Settings, Pilot Cloud, or set the speech engine to On this computer.');
  try {
    const r = await fetch(new URL('/v1/health', values.cloudUrl), { signal: AbortSignal.timeout(STEP_MS - 1000) });
    if (!r.ok) return bad('cloud', `Pilot Cloud: the server answers ${r.status}.`, 'Try again later, or set the speech engine to On this computer.');
    return ok('cloud', 'Pilot Cloud: the server answers and a token is set.');
  } catch {
    return bad('cloud', `Pilot Cloud: ${new URL(values.cloudUrl).host} does not answer.`, 'Check the internet connection and the server address in Settings.');
  }
}

async function disk({ stateDir, statfs }) {
  let dir = stateDir;
  while (!fs.existsSync(dir) && dir !== '/' && dir.length > 3) dir = dir.replace(/[\\/][^\\/]+[\\/]?$/, '') || '/';
  const s = await statfs(dir);
  const free = s.bavail * s.bsize, gb = (free / 1024 ** 3).toFixed(1);
  if (free < FREE_MIN) return bad('disk', `Disk: only ${gb} GB free.`, 'Free some space: speech models and the day log need room.');
  if (free < FREE_LOW) return warn('disk', `Disk: ${gb} GB free.`, 'Free some space before you download a larger speech model.');
  return ok('disk', `Disk: ${gb} GB free.`);
}

const CHECKS = { mic, models, typing, login, network, cloud, disk };
const TITLES = { mic: 'Microphone', models: 'Speech models', typing: 'Typing', login: 'Sign-in', network: 'Network', cloud: 'Pilot Cloud', disk: 'Disk' };

// Every check at once, each with a time limit -> [{ id, status: 'ok'|'warn'|'fail', text, fix }]. A check that throws
// or hangs is a failure with its cause; nothing is retried or changed.
export async function doctor({ os = process.platform, values, desk = null, speech = null, providers = null, stateDir,
  fetch = globalThis.fetch, statfs = fs.promises.statfs, which = onPath, mics = listMics } = {}) {
  const ctx = { os, values, desk, speech, providers, stateDir, fetch, statfs, which, mics };
  return Promise.all(Object.entries(CHECKS).map(([id, check]) => within(check(ctx)).catch((e) =>
    bad(id, `${TITLES[id]}: the check failed (${String(e?.message || e).split('\n')[0].slice(0, 120)}).`, 'Run pilot doctor again. If it fails again, restart Pilot.'))));
}

// One line per check, for the CLI.
export const format = (checks) => checks.map((c) => `${c.status === 'ok' ? 'ok  ' : c.status}  ${c.text}${c.fix ? ` Fix: ${c.fix}` : ''}`).join('\n');

// An agent error -> the cause and the next step. Unknown errors keep their text and point to pilot doctor.
const REASONS = [
  [/usage limit|limit reached|out of (?:credits|usage)|quota|credit balance|billing/i, 'The agent reached its usage limit. Wait until it resets, or sign in with an API key in Settings.'],
  [/rate.?limit|\b429\b|too many requests/i, 'The agent gets too many requests right now. Wait a minute and try again.'],
  [/\b40[13]\b|unauthori[sz]ed|forbidden|not logged in|not signed in|log ?in again|invalid (?:api )?key|authentication|expired token|oauth/i, 'The agent is not signed in. Sign in again from Settings, or run pilot login.'],
  [/overloaded|\b5(?:00|02|03|29)\b|server error|service unavailable/i, 'The agent\'s server is busy. Try again in a minute.'],
  [/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|getaddrinfo|socket hang up|timed out/i, 'The agent cannot reach its server. Check the internet connection, then run pilot doctor.'],
];
export function explain(message) {
  const text = String(message ?? '').trim() || 'The agent failed.';
  const hit = REASONS.find(([re]) => re.test(text));
  return hit ? hit[1] : /pilot doctor/.test(text) ? text : `${text.replace(/[.\s]*$/, '.')} Run pilot doctor to find the cause.`;
}
