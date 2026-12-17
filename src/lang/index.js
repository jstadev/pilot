// Language packs: the words of smart dictation, instant commands and stop words, one data file per language
// (src/lang/<code>.js). This file loads and checks them, and turns them into the lookup tables of src/dictation.js and
// src/instant.js. Packs hold plain phrases, never regular expressions: matching is by whole folded phrase, so a pack
// cannot slow a match down. Ported in part from freefall (MIT): src/freefall/audio/utterance.py (_norm, is_stop and its
// stop words, the polite words around a stop) and src/freefall/decide/local.py (the back-out words per language).
import ar from './ar.js';
import de from './de.js';
import el from './el.js';
import en from './en.js';
import es from './es.js';
import fr from './fr.js';
import hi from './hi.js';
import it from './it.js';
import ja from './ja.js';
import ko from './ko.js';
import nl from './nl.js';
import pl from './pl.js';
import pt from './pt.js';
import ru from './ru.js';
import tr from './tr.js';
import uk from './uk.js';
import zh from './zh.js';

const PACKS = { en, el, es, fr, de, it, pt, nl, pl, ru, uk, tr, ar, hi, zh, ja, ko };
export const CODES = Object.keys(PACKS);
// Each language by its own name ("Deutsch"), for the language choices of the UI.
export const NAMES = Object.fromEntries(CODES.map((c) => [c, PACKS[c].name]));
// The named shortcuts of src/instant.js (SHORTCUTS there).
export const SHORTCUTS = ['copy', 'paste', 'cut', 'undo', 'redo', 'selectAll', 'newTab', 'closeTab', 'nextTab', 'prevTab', 'back',
  'forward', 'reload', 'zoomIn', 'zoomOut', 'zoomReset', 'top', 'bottom'];
const INSTANT_LISTS = ['scrollDown', 'scrollUp', 'little', 'lot', 'again', 'againLittle', 'press', 'type', 'open', 'go', 'polite', 'task', 'articles'];
// Spoken punctuation and layout: the values of SPOKEN in src/dictation.js.
const MARKS = [',', '.', '?', '!', ':', ';'];
const LAYOUT = ['\n', '\n\n', 'bullet', 'open', 'close'];
// The key names of spokenCombo() in src/instant.js that a pack may map its own key words to.
const KEYS = ['enter', 'esc', 'tab', 'space', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup',
  'pagedown', 'insert', 'ctrl', 'shift', 'alt', 'super', 'cmd'];
const MAX_PHRASE = 60;
const MAX_TEXT = 500;

// The match form: lower case, single spaces, no accents of Latin, Greek and Cyrillic letters and no Arabic short vowels.
// Other marks stay: a Hindi vowel sign or a Japanese voicing mark changes the word.
export const fold = (s) => s.toLowerCase().replace(/’/g, "'").normalize('NFD').replace(/[\u0300-\u036f\u0640\u064b-\u065f\u0670]/g, '')
  .normalize('NFC').replace(/\s+/g, ' ').trim();
// The word form of src/dictation.js bare(): its tokens are compared in this form.
export const bare = (t) => t.toLowerCase().replace(/’/g, "'").normalize('NFD').replace(/\p{Mn}/gu, '')
  .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
// An utterance for matching: folded, punctuation (any script) out, except ' - and . inside words ("youtube.com").
const words = (s) => fold(s.replace(/[^\p{L}\p{N}\p{M}\s'.-]/gu, ' ')).replace(/(^| )['.-]+|['.-]+(?= |$)/g, '$1').trim();

// ---- Validation ----

const isList = (v) => Array.isArray(v) && v.length > 0;
function phrases(errors, where, list, { single = false } = {}) {
  if (!isList(list)) return errors.push(`${where} must be a non-empty list.`);
  const seen = new Set();
  for (const p of list) {
    if (typeof p !== 'string' || !p.trim() || p.length > MAX_PHRASE || /[\p{Cc}]/u.test(p)) { errors.push(`${where} has a bad phrase ${JSON.stringify(String(p).slice(0, 70))}.`); continue; }
    const f = words(p);
    if (!f) errors.push(`${where} has a phrase with no letters: ${JSON.stringify(p)}.`);
    else if (single && f.includes(' ')) errors.push(`${where} must hold single words: ${JSON.stringify(p)}.`);
    else if (seen.has(f)) errors.push(`${where} has ${JSON.stringify(p)} twice.`);
    seen.add(f);
  }
}
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// A pack -> the list of its faults (empty when it is good). The tests run this on every pack.
export function validate(pack, code = pack?.code) {
  const errors = [];
  if (!plain(pack)) return ['The pack must be an object.'];
  if (pack.code !== code || !CODES.includes(code)) errors.push(`The pack code ${JSON.stringify(pack.code)} is not ${JSON.stringify(code)}.`);
  for (const k of ['name', 'english']) if (typeof pack[k] !== 'string' || !pack[k].trim() || pack[k].length > 40) errors.push(`${k} must be a short text.`);
  if (!['ltr', 'rtl'].includes(pack.dir)) errors.push('dir must be "ltr" or "rtl".');
  if (typeof pack.spaced !== 'boolean') errors.push('spaced must be true or false.');
  if (pack.verbLast !== undefined && typeof pack.verbLast !== 'boolean') errors.push('verbLast must be true or false.');
  if (pack.particles !== undefined) phrases(errors, 'particles', pack.particles, { single: true });
  const d = pack.dictation, i = pack.instant;
  if (!plain(d)) errors.push('dictation must be an object.');
  else {
    phrases(errors, 'dictation.fillers', d.fillers, { single: pack.spaced });
    phrases(errors, 'dictation.corrections', d.corrections);
    phrases(errors, 'dictation.articles', d.articles, { single: true });
    phrases(errors, 'dictation.doubles', d.doubles, { single: true });
    for (const k of ['erase', 'undo']) phrases(errors, `dictation.edits.${k}`, d.edits?.[k]);
    if (!plain(d.spoken)) errors.push('dictation.spoken must be an object.');
    else {
      for (const k of Object.keys(d.spoken)) {
        if (!MARKS.includes(k) && !LAYOUT.includes(k)) errors.push(`dictation.spoken has an unknown mark ${JSON.stringify(k)}.`);
        else phrases(errors, `dictation.spoken[${JSON.stringify(k)}]`, d.spoken[k]);
      }
      for (const k of [',', '.', '?', '\n', '\n\n']) if (!d.spoken[k]) errors.push(`dictation.spoken needs ${JSON.stringify(k)}.`);
      const single = new Set(Object.values(d.spoken).flat().filter((p) => typeof p === 'string').map(words).filter((f) => !f.includes(' ')));
      phrases(errors, 'dictation.guarded', d.guarded, { single: true });
      for (const g of d.guarded ?? []) if (typeof g === 'string' && !single.has(words(g))) errors.push(`dictation.guarded word ${JSON.stringify(g)} is not a spoken mark.`);
    }
    if (d.marks !== undefined) {
      if (!plain(d.marks)) errors.push('dictation.marks must be an object.');
      else for (const [k, v] of Object.entries(d.marks)) {
        if (!MARKS.includes(k) || typeof v !== 'string' || !v || v.length > 2) errors.push(`dictation.marks has a bad entry ${JSON.stringify(k)}.`);
      }
    }
  }
  if (!plain(i)) errors.push('instant must be an object.');
  else {
    for (const k of SHORTCUTS) phrases(errors, `instant.${k}`, i[k]);
    for (const k of INSTANT_LISTS) phrases(errors, `instant.${k}`, i[k]);
    for (const k of Object.keys(i)) if (!SHORTCUTS.includes(k) && !INSTANT_LISTS.includes(k) && k !== 'keys') errors.push(`instant has an unknown list ${JSON.stringify(k)}.`);
    if (!plain(i.keys)) errors.push('instant.keys must be an object.');
    else for (const [w, k] of Object.entries(i.keys)) if (!words(w) || words(w).includes(' ') || !KEYS.includes(k)) errors.push(`instant.keys has a bad entry ${JSON.stringify(w)}.`);
  }
  phrases(errors, 'stop', pack.stop);
  // One phrase means one thing: the whole-utterance commands must not share a phrase.
  if (!errors.length) {
    const owner = new Map();
    const lists = [...SHORTCUTS.map((k) => [k, i[k]]), ['scrollDown', i.scrollDown], ['scrollUp', i.scrollUp], ['again', i.again],
      ['againLittle', i.againLittle], ['stop', pack.stop]];
    for (const [name, list] of lists) for (const p of list) {
      const f = join(pack, words(p));
      if (owner.has(f) && owner.get(f) !== name) errors.push(`${JSON.stringify(p)} is in both ${owner.get(f)} and ${name}.`);
      owner.set(f, name);
    }
  }
  return errors;
}

// Languages without spaces between words (Chinese, Japanese) match with the spaces taken out.
const join = (pack, s) => (pack.spaced ? s : s.replace(/ /g, ''));

// ---- Loading ----

const compiled = new Map();
// A language code -> its checked pack with lookup tables, or null for a code that has no pack. A bad pack throws: it is
// a fault in the code, and the tests catch it first.
export function pack(code) {
  if (typeof code !== 'string' || !Object.hasOwn(PACKS, code)) return null;
  if (compiled.has(code)) return compiled.get(code);
  const p = PACKS[code], errors = validate(p, code);
  if (errors.length) throw new Error(`The ${code} language pack is broken: ${errors.join(' ')}`);
  const f = (s) => join(p, words(s));
  const set = (list) => new Set(list.map(f));
  const longest = (list) => list.map(f).sort((a, b) => b.length - a.length);
  const out = Object.freeze({
    ...p,
    shortcuts: new Map(SHORTCUTS.flatMap((name) => p.instant[name].map((s) => [f(s), name]))),
    down: set(p.instant.scrollDown), up: set(p.instant.scrollUp), little: set(p.instant.little), lot: set(p.instant.lot),
    again: set(p.instant.again), againLittle: set(p.instant.againLittle), stops: set(p.stop),
    verbs: Object.fromEntries(['press', 'type', 'open', 'go'].map((k) => [k, longest(p.instant[k])])),
    polite: longest(p.instant.polite), task: set(p.instant.task), articles: set(p.instant.articles),
    particles: (p.particles ?? []).map(fold).sort((a, b) => b.length - a.length),
    keys: new Map(Object.entries(p.instant.keys).map(([w, k]) => [words(w), k])),
    erase: set(p.dictation.edits.erase), undoEdit: set(p.dictation.edits.undo),
  });
  compiled.set(code, out);
  return out;
}

// ---- Matching ----

// Polite words before and after (more than one is fine): "por favor, copia" -> "copia".
function strip(p, s) {
  for (let changed = true; changed;) {
    changed = false;
    for (const w of p.polite) {
      const sep = p.spaced ? ' ' : '';
      if (s.startsWith(w + sep) && s.length > w.length + sep.length) { s = s.slice(w.length + sep.length).trim(); changed = true; }
      if (s.endsWith(sep + w) && s.length > w.length + sep.length) { s = s.slice(0, -(w.length + sep.length)).trim(); changed = true; }
    }
  }
  return s;
}
// The rest after one of the verbs (before it, in a language with the verb last), or null.
function after(p, s, verbs) {
  const sep = p.spaced ? ' ' : '';
  for (const v of verbs) {
    if (s.length <= v.length + sep.length) continue;
    if (p.verbLast ? s.endsWith(sep + v) : s.startsWith(v + sep)) return (p.verbLast ? s.slice(0, s.length - v.length - sep.length) : s.slice(v.length + sep.length)).trim();
  }
  return null;
}
// The word without a case ending or particle: "youtube'a" -> "youtube", "크롬을" -> "크롬".
function unparticle(p, w) {
  for (const x of p.particles) if (fold(w).endsWith(x) && w.length > x.length) return w.slice(0, -x.length).trim();
  return w;
}
// A name to open, or null when it reads like a task for the agent ("abre el correo de Ana").
function target(p, rest) {
  let parts = unparticle(p, rest).split(' ');
  if (p.spaced && p.articles.has(parts[0]) && parts.length > 1) parts = parts.slice(1);
  if (!parts.length || parts.length > 4 || parts.some((w) => p.task.has(w))) return null;
  const name = parts.join(' ');
  return name && name.length <= MAX_PHRASE ? name : null;
}

// One utterance in agent mode and its language -> the instant command it asks for, or null (it goes to the agent).
// The result, for src/instant.js to run:
//   { shortcut: 'copy' }                       a name of SHORTCUTS
//   { scroll: 'down'|'up', amount: 'normal'|'little'|'lot' }
//   { repeat: 1 | 0.5 }                        the last instant command again, or half of it
//   { press: 'ctrl shift t' }                  key words in the English names of spokenCombo()
//   { type: 'text' }                           the text keeps its own letters
//   { open: 'name' } / { go: 'name' }          folded, for the app list and the sites
export function instant(text, code) {
  const p = pack(code);
  if (!p || typeof text !== 'string' || text.length > MAX_TEXT || /[\r\n\0]/.test(text)) return null;
  // A question is for the agent (Latin, Arabic, CJK and Greek question marks).
  if (/[?？؟;\u037e]\s*$/u.test(text.trim())) return null;
  const s = strip(p, join(p, words(text)));
  if (!s) return null;
  if (p.shortcuts.has(s)) return { shortcut: p.shortcuts.get(s) };
  const sep = p.spaced ? ' ' : '';
  for (const [dir, list] of [['down', p.down], ['up', p.up]]) {
    for (const v of list) {
      if (s === v) return { scroll: dir, amount: 'normal' };
      for (const [amount, set] of [['little', p.little], ['lot', p.lot]]) {
        if (s.startsWith(v + sep) && set.has(s.slice(v.length + sep.length))) return { scroll: dir, amount };
        if (s.endsWith(sep + v) && set.has(s.slice(0, s.length - v.length - sep.length))) return { scroll: dir, amount };
      }
    }
  }
  if (p.again.has(s)) return { repeat: 1 };
  if (p.againLittle.has(s)) return { repeat: 0.5 };
  let rest;
  if ((rest = after(p, s, p.verbs.press)) !== null) {
    const keys = rest.split(/[\s+]+/).filter(Boolean).map((w) => p.keys.get(w) ?? p.keys.get(unparticle(p, w)) ?? unparticle(p, w));
    return keys.length && keys.length <= 4 ? { press: keys.join(' ') } : null;
  }
  // Type keeps the letters as said: the verb is found in the folded text, the rest is cut from the original.
  if (after(p, s, p.verbs.type) !== null) {
    const raw = typed(p, text);
    if (raw === null) return null;
    const body = words(raw).split(' ');
    if (body.some((w) => p.task.has(w)) || (p.spaced && p.articles.has(body[0]))) return null;
    return { type: raw };
  }
  for (const kind of ['go', 'open']) {
    if ((rest = after(p, s, p.verbs[kind])) === null) continue;
    const name = target(p, rest);
    return name ? { [kind]: name } : null;
  }
  return null;
}
// The original text after the type verb (before it, with the verb last), punctuation at the end off. The verb and the
// polite words are found word by word (letter by letter without spaces); the rest stays as said.
function typed(p, text) {
  const raw = text.normalize('NFC').trim().replace(/[\s.!。！…]+$/u, '');
  const sep = p.spaced ? ' ' : '', units = p.spaced ? raw.split(/\s+/) : [...raw.replace(/\s+/g, '')];
  for (let n = 1; n < units.length; n++) {
    const verb = p.verbLast ? units.slice(-n) : units.slice(0, n);
    if (!p.verbs.type.includes(strip(p, join(p, words(verb.join(sep)))))) continue;
    let out = (p.verbLast ? units.slice(0, -n) : units.slice(n)).join(sep).replace(/^[\s,:，：、]+|[\s,:，：、]+$/gu, '');
    if (p.verbLast) out = unparticle(p, out);
    return out && !/\p{Cc}/u.test(out) ? out : null;
  }
  return null;
}

// A whole utterance that is a stop word in any language ("stop", "para", "停", "توقف"), also doubled ("stop stop").
export function isStop(text) {
  if (typeof text !== 'string' || text.length > 100) return false;
  for (const code of CODES) {
    const p = pack(code), s = strip(p, join(p, words(text)));
    if (!s) continue;
    if (p.stops.has(s)) return true;
    const parts = s.split(' ');
    if (p.spaced && parts.length >= 2 && parts.length <= 3 && new Set(parts).size === 1 && p.stops.has(parts[0])) return true;
  }
  return false;
}

// A whole utterance in dictation -> 'erase' ("borra eso") or 'undo' ("deshacer"), or null.
export function edit(text, code) {
  const p = pack(code);
  if (!p || typeof text !== 'string' || text.length > MAX_PHRASE * 2) return null;
  const s = join(p, words(text));
  return p.erase.has(s) ? 'erase' : p.undoEdit.has(s) ? 'undo' : null;
}

// The dictation tables of some languages, in the shapes of src/dictation.js: FILLERS, MARKERS, SPOKEN (longest phrase
// first), GUARDED, ARTICLES, DOUBLES, ERASE and UNDO (words joined by "_"), and MARKS (the glyph of a mark per language).
export function dictationRules(codes) {
  const list = (Array.isArray(codes) ? codes : [codes]).map(pack);
  if (!list.length || list.includes(null)) return null;
  const split = (s) => s.split(/\s+/).map(bare).filter(Boolean);
  const out = { fillers: new Set(), markers: [], spoken: [], guarded: new Set(), articles: new Set(), doubles: new Set(),
    erase: new Set(), undo: new Set(), marks: {} };
  for (const p of list) {
    const d = p.dictation;
    for (const w of d.fillers) out.fillers.add(bare(w));
    for (const m of d.corrections) out.markers.push(split(m));
    for (const [what, ps] of Object.entries(d.spoken)) for (const s of ps) out.spoken.push([split(s), what]);
    for (const w of d.guarded) out.guarded.add(bare(w));
    for (const w of d.articles) out.articles.add(bare(w));
    for (const w of d.doubles) out.doubles.add(bare(w));
    for (const s of d.edits.erase) out.erase.add(split(s).join('_'));
    for (const s of d.edits.undo) out.undo.add(split(s).join('_'));
    out.marks[p.code] = { ...d.marks };
  }
  out.markers.sort((a, b) => b.length - a.length);
  out.spoken.sort((a, b) => b[0].length - a[0].length);
  return out;
}

// Dictation languages: ISO 639-1 codes of the languages Whisper knows, tier 1 (tested, with a pack above) first. `auto`
// detects the language of each utterance; `mix` is Greek with English words inside.
export const TIER1 = ['en', 'el', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko'];
export const LANGUAGES = Object.fromEntries(('en English,el Greek,es Spanish,fr French,de German,it Italian,pt Portuguese,'
  + 'nl Dutch,pl Polish,ru Russian,uk Ukrainian,tr Turkish,ar Arabic,hi Hindi,zh Chinese,ja Japanese,ko Korean,'
  + 'af Afrikaans,am Amharic,as Assamese,az Azerbaijani,ba Bashkir,be Belarusian,bg Bulgarian,bn Bengali,bo Tibetan,'
  + 'br Breton,bs Bosnian,ca Catalan,cs Czech,cy Welsh,da Danish,et Estonian,eu Basque,fa Persian,fi Finnish,fo Faroese,'
  + 'gl Galician,gu Gujarati,ha Hausa,he Hebrew,hr Croatian,ht Haitian Creole,hu Hungarian,hy Armenian,id Indonesian,'
  + 'is Icelandic,jv Javanese,ka Georgian,kk Kazakh,km Khmer,kn Kannada,la Latin,lb Luxembourgish,ln Lingala,lo Lao,'
  + 'lt Lithuanian,lv Latvian,mg Malagasy,mi Maori,mk Macedonian,ml Malayalam,mn Mongolian,mr Marathi,ms Malay,mt Maltese,'
  + 'my Burmese,ne Nepali,nn Norwegian Nynorsk,no Norwegian,oc Occitan,pa Punjabi,ps Pashto,ro Romanian,sa Sanskrit,'
  + 'sd Sindhi,si Sinhala,sk Slovak,sl Slovenian,sn Shona,so Somali,sq Albanian,sr Serbian,su Sundanese,sv Swedish,'
  + 'sw Swahili,ta Tamil,te Telugu,tg Tajik,th Thai,tk Turkmen,tl Tagalog,tt Tatar,ur Urdu,uz Uzbek,vi Vietnamese,'
  + 'yi Yiddish,yo Yoruba').split(',').map((pair) => [pair.slice(0, 2), pair.slice(3)]));
export const LANGS = new Set(['auto', 'mix', ...Object.keys(LANGUAGES)]);
// The languages of Parakeet TDT 0.6B v3 (its model card). Every other language needs Whisper.
export const PARAKEET = new Set('bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk'.split(' '));
