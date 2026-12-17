// UI language: which language the Pilot windows use, and the text of each key in it. The strings live in
// i18n/<code>.json (flat "key": "text", with {name} slots). English is the fallback for every missing key. This file has
// no Node or DOM import: the renderer and the main process (tray menu) both load it.

export const LANGUAGES = ['en', 'el', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko'];
const RTL = new Set(['ar']);
const MAX_FILE = 256 * 1024;

// The setting uiLanguage ("auto" or a code) and the OS locales in order of preference ("pt-BR", "zh_TW") -> a code of
// LANGUAGES. "auto" takes the first locale that has a language; anything else falls back to English.
export function pick(setting, locales = []) {
  if (typeof setting === 'string' && setting !== 'auto' && LANGUAGES.includes(setting)) return setting;
  for (const l of Array.isArray(locales) ? locales : [locales]) {
    const code = typeof l === 'string' ? l.trim().toLowerCase().split(/[-_.@]/)[0] : '';
    if (LANGUAGES.includes(code)) return code;
  }
  return 'en';
}

export const dir = (code) => (RTL.has(code) ? 'rtl' : 'ltr');

// The text of a language file -> its strings, with only string values of at most 1000 characters. A file that is not a
// flat JSON object of strings gives an empty table, so the UI falls back to English instead of breaking.
export function parse(text) {
  if (typeof text !== 'string' || text.length > MAX_FILE) return {};
  let raw;
  try { raw = JSON.parse(text); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = Object.create(null);
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v.trim() && v.length <= 1000) out[k] = v;
  return out;
}

// A translator: t(key, { name: 'Claude' }) -> the text in the language, else in English, else the key itself (a missing
// key shows up in the UI instead of an empty label). Slots without a value stay as written.
export function translator(strings, english = strings) {
  return (key, vars) => {
    const text = Object.hasOwn(strings, key) ? strings[key] : Object.hasOwn(english, key) ? english[key] : key;
    return vars ? text.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) && vars[k] != null ? String(vars[k]) : m)) : text;
  };
}

// The language and its translator. read(file) -> the text of i18n/<file> (fetch in the renderer, fs in main and tests);
// it may be async. Only names from LANGUAGES reach read().
export async function load(code, read) {
  const lang = LANGUAGES.includes(code) ? code : 'en';
  const get = async (c) => { try { return parse(await read(`${c}.json`)); } catch { return {}; } };
  const english = await get('en');
  const strings = lang === 'en' ? english : await get(lang);
  return { lang, dir: dir(lang), t: translator(strings, english) };
}

// The label, help and choice texts of a setting of the settings event (src/settings.js schema), in the UI language.
// The English text of the schema is the fallback, so a new setting shows before it has a translation.
export function setting(t, spec) {
  const k = spec.key.startsWith('keys.') ? 'set.keys.help' : `set.${spec.key}.help`;
  const own = (key, english) => { const v = t(key); return v === key ? english : v; };
  return { ...spec, label: own(`set.${spec.key}`, spec.label), help: own(k, spec.help) };
}
// A spoken language (the lang setting) is named in the UI language by Intl.DisplayNames, which knows every code;
// "auto" and "mix" come from the language files. uiLang: the code of the UI language.
export function choice(t, key, { value, label, ...rest }, uiLang = 'en') {
  const v = t(`opt.${key}.${value}`);
  if (v !== `opt.${key}.${value}`) return { value, label: v, ...rest };
  if (key === 'lang' && /^[a-z]{2,3}$/.test(value)) {
    try { return { value, label: new Intl.DisplayNames([uiLang], { type: 'language' }).of(value) || label, ...rest }; } catch { /* unknown code */ }
  }
  return { value, label, ...rest };
}
