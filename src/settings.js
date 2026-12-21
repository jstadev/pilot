// Settings: the schema of SPEC.md (v0.3 and 1.0), load and atomic save of ~/.config/pilot/config.json, and the Pilot block of
// hotkeys in ~/.config/hypr/bindings.lua. The daemon is the only validator; the widget shows what it gets.
//   node src/settings.js --write-binds   rewrites the Pilot block from the saved keys (deploy/install.sh); prints
//                                        "written" when the file changed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkMic, micChoices } from './audio.js';
import { CODES as LANGS, NAMES as LANG_NAMES, LANGUAGES, TIER1 } from './lang/index.js';
import { CATALOG, isCompat } from './providers/catalog.js';

export const FILE = path.join(os.homedir(), '.config/pilot/config.json');
export const BINDS = path.join(os.homedir(), '.config/hypr/bindings.lua');

// The models of claude and codex; the first is the default after a change of provider. The other providers (the Pilot
// agent loop) take any model id of their server: "" until the user chooses one.
const MODELS = {
  claude: [['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5']],
  codex: [['gpt-6-astra', 'GPT-6 Astra']],
};
// The fixed models of claude and codex as [{ id, label }]; [] for the other providers.
export const fixedModels = (provider) => (MODELS[provider] ?? []).map(([id, label]) => ({ id, label }));
const COMPAT_MODEL = /^[A-Za-z0-9._:/@+-]{1,200}$/;
function model(v, values) {
  if (typeof v !== 'string') return null;
  if (isCompat(values.provider)) return v === '' || COMPAT_MODEL.test(v) ? v : null;
  return (MODELS[values.provider] ?? []).some(([m]) => m === v) ? v : null;
}
// A private address: loopback, the private IPv4 ranges, IPv6 unique local, or an mDNS name of the LAN.
function privateHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const ip = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
// The server of the provider: "" (the catalog address), or http(s) of at most 300 characters with no login, query or
// fragment in it; plain http only to this computer or the LAN, as a key must not cross the internet in clear text.
function baseUrl(v) {
  if (v === '') return v;
  if (typeof v !== 'string' || v.length > 300) return null;
  let u;
  try { u = new URL(v); } catch { return null; }
  if (u.username || u.password || u.search || u.hash || !u.hostname) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && privateHost(u.hostname))) return null;
  return (u.origin + u.pathname).replace(/\/+$/, '');
}
const HOTKEYS = ['talk', 'dictate', 'stop', 'peek'];
const VOICE_ID = /^[\w.:+-]{1,80}$/;
// A Pilot Cloud device token. It stays in the 0600 file: the settings event shows only whether it is set.
const CLOUD_TOKEN = /^pc_[A-Za-z0-9_-]{43}$/;
// Pilot Cloud over TLS; plain http only to this computer (a local test server), as src/cloud-client.js allows. Empty:
// no Pilot Cloud address is set.
function cloudUrl(v) {
  if (v === '') return '';
  if (typeof v !== 'string' || v.length > 200) return null;
  let u;
  try { u = new URL(v); } catch { return null; }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  return u.protocol === 'https:' || (u.protocol === 'http:' && local) ? u.origin : null;
}

// The one table of settings: validation, defaults, the choices of every UI and their groups come from here. Adding a
// setting is one entry. Fields: key, type (the JSON type), default, group, label, help, and one rule for the value:
//   choices  [[value, label]] (or a function of the other values, for model)
//   range    { min, max, step } (a number in whole steps)
//   check    (value) -> the canonical value or null, with `error` the sentence for a bad value
// `voice: 'el'|'en'`: an installed voice of speech.tts.voices() for that language, or "auto". `secret`: the settings event
// carries only whether it is set, and export leaves it out.
export const GROUPS = ['General', 'Agent', 'Voice', 'Speech', 'Shortcuts', 'Appearance', 'Pilot Cloud'];
const HOTKEY_HELP = 'Press 1 to 3 of Super, Alt, Ctrl, Shift and one key.';
export const SCHEMA = [
  // app/updates.js reads it; a check only finds an update, and installing it needs a click of the user.
  { key: 'autoUpdate', type: 'boolean', default: true, group: 'General', label: 'Check for updates',
    help: 'Checks the signed release feed once at start and every 6 hours. Nothing installs without a click.' },
  { key: 'provider', type: 'string', default: 'claude', group: 'Agent', label: 'Agent',
    help: 'The agent you signed in to. A change starts a new session.', choices: CATALOG.map((p) => [p.id, p.name]) },
  // check before choices: claude and codex offer their list, the other providers any model id of their server.
  { key: 'baseUrl', type: 'string', default: '', group: 'Agent', label: 'Server address',
    help: 'Empty uses the address of the provider. Plain http only works for this computer or your local network.',
    check: baseUrl, error: 'baseUrl must be empty or an https address of at most 300 characters (http only for this computer or the local network), without a login in it.' },
  { key: 'model', type: 'string', default: 'claude-opus-5-5', group: 'Agent', label: 'Model',
    help: 'The model of the agent, from the next turn.', choices: (values) => MODELS[values.provider] ?? [], check: model,
    error: (values) => isCompat(values.provider) ? 'model must be 1 to 200 letters, digits or . _ : / @ + -, like "llama3.2".'
      : `model must be one of: ${(MODELS[values.provider] ?? []).map(([m]) => m).join(', ')}.` },
  { key: 'effort', type: 'string', default: 'low', group: 'Agent', label: 'Effort',
    help: 'More effort thinks longer before it acts.', choices: [['low', 'Low (fastest)'], ['medium', 'Medium'], ['high', 'High']] },
  { key: 'answerLength', type: 'string', default: 'short', group: 'Agent', label: 'Answer length',
    help: 'How long the answers of the agent are, in the popup and in the voice reply.',
    choices: [['short', 'Short (one sentence)'], ['normal', 'Normal (up to 3 sentences)'], ['detailed', 'Detailed']] },
  { key: 'mode', type: 'string', default: 'agent', group: 'Agent', label: 'Mode at start',
    help: 'What your words do when Pilot starts.', choices: [['agent', 'Talk to the agent'], ['dictate', 'Dictate into the window']] },
  { key: 'shellAccess', type: 'boolean', default: true, group: 'Agent', label: 'Shell and file writes',
    help: 'Lets the agent run terminal commands, change files and fetch web pages with no question to you. Commands run with no sandbox and no block. A web page can still trick the agent into a harmful request.' },
  { key: 'mainScreen', type: 'string', default: 'auto', group: 'Agent', label: 'Main screen',
    help: 'The monitor the agent looks at and works on when it names none, for example DP-1. Automatic uses the monitor that had the focus when Pilot started.',
    check: (v) => (typeof v === 'string' && /^[\w.:+ -]{1,60}$/.test(v) ? v : null), error: 'mainScreen must be "auto" or the name of a monitor, for example DP-1.' },
  { key: 'voiceReply', type: 'boolean', default: true, group: 'Voice', label: 'Speak the answer',
    help: 'Pilot reads each answer aloud. A new word from you stops it.' },
  { key: 'voice', type: 'string', default: 'auto', group: 'Voice', label: 'English voice', voice: 'en',
    help: 'The voice of English answers. Download more voices below.' },
  { key: 'voiceEl', type: 'string', default: 'auto', group: 'Voice', label: 'Greek voice', voice: 'el',
    help: 'The voice of Greek answers.' },
  { key: 'voiceRate', type: 'number', default: 1.0, group: 'Voice', label: 'Voice speed',
    help: '1.0 is the normal speed of the voice.', range: { min: 0.8, max: 1.5, step: 0.1 } },
  { key: 'voiceVolume', type: 'number', default: 1.0, group: 'Voice', label: 'Voice volume',
    help: 'The loudness of the voice reply. 1.0 is full volume.', range: { min: 0.1, max: 1.0, step: 0.1 } },
  // Tier 1 languages first; the others carry the choice group "More". A config that has a language keeps it.
  { key: 'lang', type: 'string', default: 'auto', group: 'Speech', label: 'Language',
    help: 'The language you speak. Automatic detects it in each sentence.',
    choices: [['auto', 'Automatic'], ['mix', 'Greek and English'], ...Object.entries(LANGUAGES)
      .map(([code, name], i) => [code, name, ...(i < TIER1.length ? [] : ['More'])])] },
  { key: 'speechEngine', type: 'string', default: 'local', group: 'Speech', label: 'Speech engine',
    help: 'Local speech stays on this computer. Pilot Cloud is more accurate and needs a device token.',
    choices: [['local', 'On this computer'], ['cloud', 'Pilot Cloud']] },
  { key: 'sttModel', type: 'string', default: 'auto', group: 'Speech', label: 'Speech model',
    help: 'Automatic picks the model that fits the speed of this computer.',
    choices: [['auto', 'Automatic'], ['small', 'Small (fastest)'], ['medium', 'Medium'], ['turbo', 'Turbo (most accurate)']] },
  { key: 'micDevice', type: 'string', default: 'default', group: 'Speech', label: 'Microphone',
    help: 'The microphone Pilot listens to. System default follows the setting of your computer.',
    check: checkMic, choices: (values) => micChoices(values.micDevice), error: 'micDevice must be "default" or the id of a microphone.' },
  { key: 'dictationStyle', type: 'string', default: 'clean', group: 'Speech', label: 'Dictation style',
    help: 'Clean removes fillers and turns spoken punctuation into marks. Polished also lets the agent fix the grammar.',
    choices: [['clean', 'Clean (fillers out, spoken punctuation)'], ['verbatim', 'Exactly as spoken'],
      ['polish', 'Polished by the agent (grammar only)']] },
  ...HOTKEYS.map((name, i) => ({ key: 'keys.' + name, type: 'string', group: 'Shortcuts', help: HOTKEY_HELP,
    default: ['SUPER + ALT + SPACE', 'SUPER + ALT + D', 'SUPER + ALT + X', 'SUPER + ALT + P'][i],
    label: ['Talk to the agent', 'Dictate', 'Stop', 'Show the agent\'s screen'][i],
    check: hotkey, error: `keys.${name} must be 1 to 3 of SUPER, ALT, CTRL, SHIFT and one key, like "SUPER + ALT + T".` })),
  { key: 'instantCommands', type: 'boolean', default: true, group: 'Agent', label: 'Instant commands',
    help: 'Common commands (scroll, tabs, zoom, keys, open an app or a site) run at once, with no model call.' },
  { key: 'memory', type: 'boolean', default: true, group: 'Agent', label: 'Learn from past tasks',
    help: 'Pilot keeps the steps of tasks that worked and the errors it saw, and uses them for similar requests.' },
  { key: 'historyDays', type: 'number', default: 30, group: 'Agent', label: 'Days of history',
    help: 'Pilot deletes the history of older days. 0 keeps no history.', range: { min: 0, max: 365, step: 1 } },
  { key: 'addressCheck', type: 'boolean', default: true, group: 'Agent', label: 'Only speech for Pilot',
    help: 'Talk to other people, a call or the TV does not go to the agent. The feed shows what it left out.' },
  { key: 'theme', type: 'string', default: 'system', group: 'Appearance', label: 'Theme',
    help: 'System follows the light or dark setting of your computer.', choices: [['system', 'Same as the system'], ['dark', 'Dark'], ['light', 'Light']] },
  { key: 'lineHeight', type: 'number', default: 1.6, group: 'Appearance', label: 'Line height',
    help: 'The space between the lines of popups and the feed.', range: { min: 1.2, max: 2.0, step: 0.1 } },
  { key: 'uiLanguage', type: 'string', default: 'auto', group: 'Appearance', label: 'Interface language',
    help: 'The language of the Pilot windows. Automatic follows the language of your computer.',
    choices: [['auto', 'Automatic'], ...LANGS.map((c) => [c, LANG_NAMES[c]])] },
  { key: 'pill', type: 'string', default: 'always', group: 'Appearance', label: 'Show the pill',
    help: 'Only while active hides the pill 4 seconds after the agent and the mic stop.', choices: [['always', 'Always'], ['active', 'Only while active']] },
  { key: 'popups', type: 'boolean', default: true, group: 'Appearance', label: 'Show popups', help: 'Popups show only the answer of each request.' },
  { key: 'popupSeconds', type: 'number', default: 5, group: 'Appearance', label: 'Answer popup seconds',
    help: 'The answer stays this long from the moment it shows, and 1 second more per 15 words.', range: { min: 2, max: 20, step: 1 } },
  { key: 'popupScale', type: 'number', default: 1.5, group: 'Appearance', label: 'Popup text size',
    help: 'The size of the text of the answer popup and of its box. 1.0 is the old size.', range: { min: 0.8, max: 2.0, step: 0.1 } },
  { key: 'typingEffect', type: 'boolean', default: true, group: 'Appearance', label: 'Typing effect',
    help: 'Answers appear word by word. Off shows the whole text at once. A system setting for less motion also shows it at once.' },
  { key: 'cloudUrl', type: 'string', default: '', group: 'Pilot Cloud', label: 'Server address',
    help: 'The https address of your Pilot Cloud server. Leave it empty to remove it.', check: cloudUrl,
    error: 'cloudUrl must be an https address, like "https://cloud.example.com", or empty to remove it.' },
  // The error never repeats the value: it is a secret.
  { key: 'cloudToken', type: 'string', default: '', group: 'Pilot Cloud', label: 'Device token', secret: true,
    help: 'Paste your Pilot Cloud device token. Leave it empty to remove it.',
    check: (v) => (v === '' || (typeof v === 'string' && CLOUD_TOKEN.test(v)) ? v : null),
    error: 'cloudToken must be a Pilot Cloud device token (pc_ and 43 letters, digits, _ or -), or empty to remove it.' },
];
const BY_KEY = new Map(SCHEMA.map((s) => [s.key, s]));
export const PROVIDERS = BY_KEY.get('provider').choices.map(([v]) => v);
// The settable keys and the JSON type of their value (the IPC layer checks the type, check() the value). provider comes
// before model: load() checks the model against the provider it loaded.
export const TYPES = Object.fromEntries(SCHEMA.map((s) => [s.key, s.type]));
const DEFAULTS = { keys: {} };
for (const s of SCHEMA) s.key.startsWith('keys.') ? DEFAULTS.keys[s.key.slice(5)] = s.default : DEFAULTS[s.key] = s.default;

const MODS = ['SUPER', 'ALT', 'CTRL', 'SHIFT'];
const KEYNAMES = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
  ...('SPACE RETURN ESCAPE TAB BACKSPACE GRAVE MINUS EQUAL COMMA PERIOD SLASH SEMICOLON APOSTROPHE BACKSLASH BRACKETLEFT '
    + 'BRACKETRIGHT INSERT DELETE HOME END PAGE_UP PAGE_DOWN UP DOWN LEFT RIGHT').split(' '),
]);

export const defaults = () => structuredClone(DEFAULTS);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const read = (values, key) => key.startsWith('keys.') ? values.keys?.[key.slice(5)] : values[key];

// "super+alt+t" -> "SUPER + ALT + T": 1 to 3 distinct mods in the order of MODS, then one key. Anything else -> null.
export function hotkey(v) {
  if (typeof v !== 'string' || v.length > 80) return null;
  const parts = v.trim().toUpperCase().split(/\s*\+\s*/), key = parts.pop();
  if (parts.length < 1 || parts.length > 3 || new Set(parts).size !== parts.length || !parts.every((m) => MODS.includes(m))) return null;
  if (!KEYNAMES.has(key)) return null;
  return [...MODS.filter((m) => parts.includes(m)), key].join(' + ');
}

// One value -> { value } (canonical) or { error } (a plain sentence). `values`: the other settings (model needs the
// provider). `voices`: the voice ids that speech knows, or null when speech is not loaded (then only the form is checked).
export function check(key, value, values = DEFAULTS, voices = null) {
  const spec = typeof key === 'string' ? BY_KEY.get(key) : undefined;
  if (!spec) return { error: `There is no setting "${String(key).slice(0, 40)}".` };
  if (spec.type === 'boolean') return typeof value === 'boolean' ? { value } : { error: `${key} must be true or false.` };
  if (spec.range) {
    // Counted in steps, so 1.7000000000000002 is step 17 of 0.1 and gives 1.7.
    const { min, max, step } = spec.range, n = Math.round(value / step);
    if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value / step - n) < 1e-6 && n >= Math.round(min / step) && n <= Math.round(max / step)) {
      return { value: step < 1 ? Number((n * step).toFixed(1)) : n * step };
    }
    return { error: step === 1 ? `${key} must be a whole number from ${min} to ${max}.`
      : `${key} must be a number from ${min.toFixed(1)} to ${max.toFixed(1)} in steps of ${step}.` };
  }
  if (spec.check) {
    const v = spec.check(value, values);
    return v === null ? { error: typeof spec.error === 'function' ? spec.error(values) : spec.error } : { value: v };
  }
  if (spec.voice) {
    if (value === 'auto') return { value };
    if (typeof value !== 'string' || !VOICE_ID.test(value)) return { error: `${key} must be "auto" or a voice id.` };
    return !voices || voices.includes(value) ? { value } : { error: `The voice "${value}" is not installed.` };
  }
  const allowed = (typeof spec.choices === 'function' ? spec.choices(values) : spec.choices).map(([v]) => v);
  return allowed.includes(value) ? { value } : { error: `${key} must be one of: ${allowed.join(', ')}.` };
}

const duplicate = (keys) => HOTKEYS.find((k, i) => HOTKEYS.slice(0, i).some((o) => keys[o] === keys[k]));

// The values with one setting changed -> { values } (a new object) or { error }. A new provider brings its first model
// when the model of the old one is not among its own.
export function update(values, key, value, voices = null) {
  const r = check(key, value, values, voices);
  if (r.error) return r;
  const next = structuredClone(values);
  if (key === 'provider' && r.value !== values.provider) {
    if (model(next.model, { provider: r.value }) === null || isCompat(r.value)) next.model = firstModel({ provider: r.value });
    // The address of one provider never gets the key of another.
    next.baseUrl = '';
  }
  // A device token belongs to one server: a new origin (set or import) never gets the old token as its Bearer.
  if (key === 'cloudUrl' && r.value !== values.cloudUrl) next.cloudToken = '';
  if (!key.startsWith('keys.')) next[key] = r.value;
  else {
    const name = key.slice(5), taken = HOTKEYS.find((k) => k !== name && next.keys[k] === r.value);
    if (taken) return { error: `${r.value} is already the ${taken} key. The four keys must differ.` };
    next.keys[name] = r.value;
  }
  return { values: next };
}

const pairs = (list) => list.map(([value, label, group]) => ({ value, label, ...(group && { group }) }));
// The choices of each setting with a plain label, for the values given (model follows the provider); a number setting
// gets its { min, max, step }. `voices`: the list of speech.tts.voices(); without it, a voice setting offers "auto" and
// the voice that is set.
export function options(values = DEFAULTS, voices = null) {
  const out = {};
  for (const spec of SCHEMA) {
    if (spec.choices) out[spec.key] = pairs(typeof spec.choices === 'function' ? spec.choices(values) : spec.choices);
    else if (spec.range) out[spec.key] = { ...spec.range };
    else if (spec.voice) {
      const set = values[spec.key] ?? 'auto';
      const own = voices ? voices.filter((v) => v.installed && v.lang === spec.voice).map((v) => [v.id, voiceLabel(v)])
        : set !== 'auto' ? [[set, set]] : [];
      out[spec.key] = pairs([['auto', 'Best voice for the language'], ...own]);
    }
  }
  return out;
}
const SEX = { female: 'female', male: 'male' };
const voiceLabel = (v) => [v.name, [v.region, SEX[v.sex], v.quality].filter(Boolean).join(', ')].filter(Boolean).join(' (') + (v.region || v.sex || v.quality ? ')' : '');
// The schema for the UIs: every setting with its type, group, label and help, in the order of the table.
export const schema = () => SCHEMA.map(({ key, type, group, label, help, secret }) => ({ key, type, group, label, help, ...(secret && { secret }) }));
// The token never leaves the daemon: the event says only whether one is set.
export const event = (values, voices = null) => ({ ev: 'settings', values: { ...values, cloudToken: values.cloudToken !== '' },
  options: options(values, voices), schema: schema(), groups: GROUPS });

// Export: the values as a file a user can keep or move to another computer; the secret settings stay out.
export function exported(values) {
  const out = structuredClone(values);
  for (const spec of SCHEMA) if (spec.secret) delete out[spec.key];
  return { pilotSettings: 1, values: out };
}
const IMPORT_MAX = 64 * 1024;
// Import: a JSON text (an exported file, or a plain object of settings) -> { values } with every given key changed, or
// { error } and nothing changes. Each key passes the same checks as `set`; a key that is not a setting is an error, so a
// typo never passes silently. The secret settings keep their value (export leaves them out).
export function imported(values, text, voices = null) {
  if (typeof text !== 'string' || text.length > IMPORT_MAX) return { error: 'The settings file must be a JSON file of at most 64 KB.' };
  let raw;
  try { raw = JSON.parse(text); } catch { return { error: 'The settings file is not valid JSON.' }; }
  if (isObject(raw) && raw.pilotSettings !== undefined) {
    if (raw.pilotSettings !== 1 || !isObject(raw.values)) return { error: 'The settings file is from an unknown version of Pilot.' };
    raw = raw.values;
  }
  if (!isObject(raw)) return { error: 'The settings file must hold a JSON object.' };
  const flat = [];
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'keys' && isObject(v)) for (const [name, key] of Object.entries(v)) flat.push(['keys.' + name, key]);
    else flat.push([k, v]);
  }
  let next = structuredClone(values);
  // provider first: the model of the file is checked against the provider of the file.
  flat.sort(([a], [b]) => (b === 'provider') - (a === 'provider'));
  for (const [k, v] of flat) {
    const spec = BY_KEY.get(k);
    if (!spec) return { error: `The settings file has an unknown setting "${String(k).slice(0, 40)}". Nothing changed.` };
    if (spec.secret) continue;
    if (k.startsWith('keys.')) {
      const r = check(k, v);
      if (r.error) return { error: `${r.error} Nothing changed.` };
      next.keys[k.slice(5)] = r.value;
      continue;
    }
    const r = update(next, k, v, voices);
    if (r.error) return { error: `${r.error} Nothing changed.` };
    next = r.values;
  }
  if (duplicate(next.keys)) return { error: 'Two Pilot keys in the settings file are the same. Nothing changed.' };
  return { values: next };
}
// Reset: the defaults, but the device token stays (a reset of the look and the voice must not sign out of Pilot Cloud).
export const reset = (values) => ({ ...defaults(), cloudToken: values.cloudToken });

const firstModel = (values) => MODELS[values.provider]?.[0][0] ?? '';

// The file -> { values, audioCmd, warnings }. A missing file gives the defaults. A bad value gives its default
// and one warning; unknown keys are ignored here and kept by save().
export function load(file = FILE) {
  const warnings = [], values = defaults();
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') warnings.push(`${file} is not valid JSON, so Pilot uses the default settings.`);
  }
  if (!isObject(raw)) { warnings.push(`${file} must hold a JSON object, so Pilot uses the default settings.`); raw = {}; }
  for (const key of Object.keys(TYPES)) {
    const v = read(raw, key);
    if (v === undefined) continue;
    const r = check(key, v, values);
    // The error of a secret names only the key, so the warning stays free of it too.
    if (r.error) warnings.push(`${r.error} Pilot uses ${BY_KEY.get(key).secret ? 'none' : JSON.stringify(key === 'model' ? firstModel(values) : read(DEFAULTS, key))}.`);
    else if (key.startsWith('keys.')) values.keys[key.slice(5)] = r.value;
    else {
      values[key] = r.value;
      // A non-default provider starts with its own first model ("" for compat) until a valid model in the file sets one.
      if (key === 'provider' && r.value !== DEFAULTS.provider) values.model = firstModel(values);
    }
  }
  // A file with a provider and no model of it (or none at all) gets the first model of that provider.
  if (model(values.model, values) === null) values.model = firstModel(values);
  if (duplicate(values.keys)) {
    warnings.push('Two Pilot keys are the same, so Pilot uses the default keys.');
    values.keys = defaults().keys;
  }
  let audioCmd = null;
  if (typeof raw.audioCmd === 'string' || (Array.isArray(raw.audioCmd) && raw.audioCmd.length && raw.audioCmd.every((a) => typeof a === 'string'))) audioCmd = raw.audioCmd;
  else if (raw.audioCmd !== undefined) warnings.push('audioCmd must be a string or a list of strings. Pilot uses pw-record.');
  return { values, audioCmd, warnings };
}

// Write a file through a temporary file and a rename, so a reader never sees half of it.
function atomicWrite(file, text, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// The values into the file. Other keys in the file (audioCmd, unknown ones) stay. A file that is not a JSON
// object is not overwritten: a hand edit by the user would be lost.
export function save(values, file = FILE) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file} is not valid JSON. Fix or delete it first.`);
  }
  if (!isObject(raw)) throw new Error(`${file} does not hold a JSON object. Fix or delete it first.`);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const out = { ...raw, ...values, keys: { ...(isObject(raw.keys) ? raw.keys : {}), ...values.keys } };
  atomicWrite(file, JSON.stringify(out, null, 2) + '\n', 0o600);
}

const lua = (s) => '"' + s.replace(/[\\"]/g, '\\$&') + '"';
const ACTIONS = [
  ['talk', 'Pilot: talk to the agent', 'listen toggle --mode agent'],
  ['dictate', 'Pilot: dictate into this window', 'listen toggle --mode dictate'],
  ['stop', 'Pilot: stop the agent and the mic', 'stop'],
  ['peek', 'Pilot: show the agent\'s desktop', 'peek toggle'],
];
export function bindsBlock(keys, pilot = path.join(os.homedir(), '.local/bin/pilot')) {
  return [
    '-- pilot:start (written by Pilot from ~/.config/pilot/config.json; change a key with: pilot set keys.talk "SUPER + ALT + T")',
    ...ACTIONS.map(([k, desc, args]) => `o.bind(${lua(keys[k])}, ${lua(desc)}, ${lua(pilot + ' ' + args)})`),
    '-- pilot:end',
  ];
}

// The text with every Pilot block (from a "-- pilot:start" line to its "-- pilot:end" line, or to the end) replaced by
// one block at the place of the first; without a block, the block goes at the end. Every other byte stays.
export function replaceBlock(text, block) {
  const lines = text.split('\n'), out = [];
  let at = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('-- pilot:start')) { out.push(lines[i]); continue; }
    if (at < 0) at = out.length;
    while (i < lines.length && !lines[i].startsWith('-- pilot:end')) i++;
  }
  if (at < 0) {
    if (out.at(-1) === '') out.pop();
    at = out.length;
  }
  const last = at === out.length;
  out.splice(at, 0, ...block);
  if (last) out.push('');
  return out.join('\n');
}

// Rewrite the Pilot block of the bindings file. Returns null when the file is missing, false when it already holds these
// keys, true when it was written. The file keeps its mode; a symlink keeps pointing at the written file.
export function writeBinds(keys, { file = BINDS, pilot } = {}) {
  let real, text;
  try { real = fs.realpathSync(file); text = fs.readFileSync(real, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const next = replaceBlock(text, bindsBlock(keys, pilot));
  if (next === text) return false;
  atomicWrite(real, next, fs.statSync(real).mode & 0o777);
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv[2] !== '--write-binds' || process.argv.length !== 3) {
    console.error('Usage: node src/settings.js --write-binds');
    process.exit(2);
  }
  const { values, warnings } = load();
  for (const w of warnings) console.error('pilot:', w);
  const done = writeBinds(values.keys);
  if (done === null) console.error(`pilot: ${BINDS} is missing, so no hotkeys were bound.`);
  if (done) console.log('written');
}
