// Dictation: a final speech part -> what Pilot types, in the meaning of the user rather than the raw transcript.
// Local rules first (well under 5 ms): noise tags, fillers, stutters, clear self-corrections, spoken punctuation and
// layout, numbers and dates as digits, a style per focused app. Edit commands ("delete that", "undo") work on the
// parts Pilot typed in this listen session. Style "polish" then asks the signed-in agent for a grammar-only rewrite
// within a time budget; on a timeout or a bad answer the clean text is typed.
// Ported in part from freefall (MIT): audio/utterance.py clean_transcript (noise tags) and the accent-free whole
// utterance match of is_stop; instant.py (exact whole phrases only, anything longer is not a command).
import { dictationRules, pack } from './lang/index.js';

export const STYLES = ['verbatim', 'clean', 'polish'];
export const POLISH_MS = 1200;
const MAX_IN = 8000;
const KEEP_PARTS = 50;

// ---- Words ----
// Lower case, no accents, no punctuation at the ends: the form every rule matches on. The typed text keeps its own form.
// The rules ask for the same token many times (half of the time of a part went here): short tokens are kept, at most
// BARE_MAX of them.
const BARE = new Map(), BARE_MAX = 4096;
const bare = (t) => {
  let b = BARE.get(t);
  if (b !== undefined) return b;
  b = t.toLowerCase().replace(/’/g, "'").normalize('NFD').replace(/\p{Mn}/gu, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (t.length <= 64) { if (BARE.size >= BARE_MAX) BARE.clear(); BARE.set(t, b); }
  return b;
};
const trail = (t) => /[^\p{L}\p{N}]*$/u.exec(t)[0];
const lead = (t) => /^[^\p{L}\p{N}]*/u.exec(t)[0];
const greek = (s) => /[\u0370-\u03ff\u1f00-\u1fff]/u.test(s);
const upper = (w) => w.replace(/^([^\p{L}]*)(\p{Ll})/u, (_, p, c) => p + c.toUpperCase());
const lower = (w) => /^[^\p{L}]*\p{Lu}\p{Ll}/u.test(w) && w.replace(/^[^\p{L}]*/u, '') !== 'I' ? w.replace(/\p{Lu}/u, (c) => c.toLowerCase()) : w;
const set = (s) => new Set(s.split(' '));
// The sentence ends and soft marks of every script the packs write (src/lang marks).
const ENDS = /[,.;:!?·،؟؛।，。？！：；、]$/u, SOFT = /[,;:،؛，；：、]+$/u, FULL = /[.।。]$/u;
const SENTENCE_END = /[.!?…。！？।؟]\s*$/u;
// A token that starts with WJ was cut out of a run of Chinese or Japanese text: it joins the text before it with no space.
const WJ = '\u2060';
const CJK_END = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}，。？！：；、]$/u;

// [BLANK_AUDIO], [ Silence ], (coughs), *laughs*, ♪ (utterance.py). Round brackets only around a short lower-case tag,
// so "(maybe)" in a sentence the model wrote with brackets stays.
const TAGS = /\[[^\]]*\]|\((?:[a-z]+ ?){1,3}\)|\*[^*\n]{1,30}\*|[♪♫]+/gu;

// Hesitation sounds. Greek: εεε, ααα, εμ, μμ (one letter "ε" or "α" alone stays: it can be a word).
const FILLERS = set('um umm ummm uh uhh uhm er erm ah ahh hmm hm mm mmm eh ehm');
const FILLER_RE = /^(?:ε{2,}|α{2,}|μ{2,}|e{2,}|εμ+|ε+μ+|χμ+|ουμ)$/u;
// Words that people double on purpose ("very very", "πολύ πολύ", "bye bye"): a repeat of these stays.
const DOUBLES = set('very really so no yes bye ha haha now there that had is long far more many go come knock '
  + 'πολυ λιγο σιγα ναι οχι ελα γεια καλα ετσι τωρα αργα γρηγορα μπραβο μακρια κοντα παρα');

// Edit commands, as a whole utterance only.
const ERASE = set('delete_that delete_this delete_it scratch_that strike_that σβησε_το σβησε_αυτο διαγραψε_το διαγραψε_αυτο');
const UNDO = set('undo undo_that undo_it αναιρεση αναιρεσε αναιρεσε_το');
const commandOf = (words, R) => {
  const key = words.join('_');
  return R.erase.has(key) ? 'erase' : R.undo.has(key) ? 'undo' : null;
};

// Self-correction markers: what follows replaces what came just before.
const MARKERS = [['no', 'wait'], ['no', 'sorry'], ['sorry', 'i', 'mean'], ['no', 'i', 'mean'], ['or', 'rather'], ['scratch', 'that'],
  ['οχι', 'εννοω'], ['οχι', 'συγγνωμη'], ['δηλαδη', 'οχι'], ['οχι', 'περιμενε'], ['συγγνωμη', 'εννοω'], ['οχι', 'θελω', 'να', 'πω']];

// Spoken punctuation and layout. A guarded word ("comma", "period", "κόμμα"...) is a real word after an article
// ("the comma", "το κόμμα" is a party) or before "of": then it stays.
const SPOKEN = [
  [['question', 'mark'], '?'], [['exclamation', 'mark'], '!'], [['exclamation', 'point'], '!'], [['full', 'stop'], '.'],
  [['new', 'line'], '\n'], [['new', 'paragraph'], '\n\n'], [['bullet', 'point'], 'bullet'], [['open', 'quote'], 'open'],
  [['close', 'quote'], 'close'], [['end', 'quote'], 'close'], [['ανω', 'κατω', 'τελεια'], ':'], [['νεα', 'γραμμη'], '\n'],
  [['νεα', 'παραγραφος'], '\n\n'], [['ανοιγουν', 'εισαγωγικα'], 'open'], [['ανοιξε', 'εισαγωγικα'], 'open'],
  [['κλεινουν', 'εισαγωγικα'], 'close'], [['κλεισε', 'εισαγωγικα'], 'close'], [['unquote'], 'close'],
  [['comma'], ','], [['κομμα'], ','], [['period'], '.'], [['τελεια'], '.'], [['ερωτηματικο'], '?'], [['θαυμαστικο'], '!'],
  [['colon'], ':'], [['semicolon'], ';'], [['bullet'], 'bullet'], [['κουκκιδα'], 'bullet'],
];
const GUARDED = set('comma κομμα period τελεια colon bullet κουκκιδα');
const ARTICLES = set('the a an this that my your his her its our their one each every το τα ενα του της των στο στα στην στη αυτο κάθε καθε');

// The word tables of a part language: Greek and English ("mix", "el", "en") are the tables above with the el and en
// packs added; another language is its own pack only (English "er" is a filler, German "er" is "he"). An unknown code
// is "mix". Built once per language.
const RULES = new Map();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function rules(lang) {
  const code = typeof lang === 'string' && lang !== 'el' && lang !== 'en' && pack(lang) ? lang : 'mix';
  if (RULES.has(code)) return RULES.get(code);
  const mix = code === 'mix', r = dictationRules(mix ? ['el', 'en'] : [code]), p = pack(mix ? 'en' : code);
  const R = mix ? {
    fillers: new Set([...FILLERS, ...r.fillers]), markers: [...MARKERS, ...r.markers].sort((a, b) => b.length - a.length),
    spoken: [...SPOKEN, ...r.spoken].sort((a, b) => b[0].length - a[0].length), guarded: new Set([...GUARDED, ...r.guarded]),
    articles: new Set([...ARTICLES, ...r.articles]), doubles: new Set([...DOUBLES, ...r.doubles]),
    erase: new Set([...ERASE, ...r.erase]), undo: new Set([...UNDO, ...r.undo]), marks: {},
  } : { ...r, marks: r.marks[code] };
  // One entry per phrase, found by its first word (by its last word for "new line line two"): a token checks only the
  // phrases that start with it.
  const by = (list, at) => {
    const m = new Map(), seen = new Set();
    for (const e of list) {
      const words = Array.isArray(e[0]) ? e[0] : e, id = words.join(' ');
      if (seen.has(id)) continue;
      seen.add(id);
      const k = words.at(at);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(e);
    }
    return m;
  };
  Object.assign(R, { code, greek: mix, french: code === 'fr', spaced: p.spaced, inside: null,
    spokenAt: by(R.spoken, 0), spokenEnd: by(R.spoken.filter(([w]) => w.length > 1), -1), markersAt: by(R.markers, 0) });
  // Chinese and Japanese write no spaces: the spoken marks and the correction words are found inside the text. A
  // guarded mark in kana ("まる", "てん") stays whole-word only: inside a word ("てんき") it is part of that word.
  if (!p.spaced) {
    // The phrases as written (bare() takes the voicing marks off "び"), for a match in the text as said.
    const kana = (w) => R.guarded.has(bare(w)) && /^[\p{sc=Hiragana}\p{sc=Katakana}ー]+$/u.test(w);
    const words = [...Object.values(p.dictation.spoken).flat().filter((w) => !kana(w)), ...p.dictation.corrections]
      .map((w) => w.normalize('NFC').replace(/\s+/g, '')).sort((a, b) => b.length - a.length).map(escape);
    R.inside = new RegExp(`(${words.join('|')})|(?<=[，。？！：；、])`, 'u');
  }
  RULES.set(code, R);
  return R;
}

// ---- Numbers ----
const EN_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const EN_ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh',
  'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth'];
const UNIT = new Map(), TEN = new Map(), HUNDRED = new Map(), ORD = new Map();
EN_UNITS.forEach((w, i) => UNIT.set(w, i));
EN_TENS.forEach((w, i) => w && TEN.set(w, i * 10));
EN_ORD.forEach((w, i) => w && ORD.set(w, i));
ORD.set('twentieth', 20).set('thirtieth', 30);
const EL = [[0, 'μηδεν'], [1, 'ενα ενας μια μια'], [2, 'δυο'], [3, 'τρια τρεις'], [4, 'τεσσερα τεσσερις'], [5, 'πεντε'], [6, 'εξι'],
  [7, 'επτα εφτα'], [8, 'οκτω οχτω'], [9, 'εννια εννεα'], [10, 'δεκα'], [11, 'εντεκα'], [12, 'δωδεκα'], [13, 'δεκατρια δεκατρεις'],
  [14, 'δεκατεσσερα δεκατεσσερις'], [15, 'δεκαπεντε'], [16, 'δεκαεξι δεκαξι'], [17, 'δεκαεπτα δεκαεφτα'], [18, 'δεκαοκτω δεκαοχτω'],
  [19, 'δεκαεννια δεκαεννεα']];
for (const [n, words] of EL) for (const w of words.split(' ')) UNIT.set(w, n);
UNIT.set('μια', 1).set('μία', 1);
for (const [n, w] of [[20, 'εικοσι'], [30, 'τριαντα'], [40, 'σαραντα'], [50, 'πενηντα'], [60, 'εξηντα'], [70, 'εβδομηντα'], [80, 'ογδοντα'], [90, 'ενενηντα']]) TEN.set(w, n);
for (const [n, stem] of [[200, 'διακοσι'], [300, 'τριακοσι'], [400, 'τετρακοσι'], [500, 'πεντακοσι'], [600, 'εξακοσι'], [700, 'επτακοσι'],
  [700, 'εφτακοσι'], [800, 'οκτακοσι'], [800, 'οχτακοσι'], [900, 'εννιακοσι']]) for (const end of ['α', 'ες', 'οι']) HUNDRED.set(stem + end, n);
HUNDRED.set('εκατο', 100).set('εκατον', 100);
const THOUSAND_EL = set('χιλια χιλιες χιλιοι');
const MONTHS = set('january february march april may june july august september october november december '
  + 'ιανουαριου φεβρουαριου μαρτιου απριλιου μαιου ιουνιου ιουλιου αυγουστου σεπτεμβριου οκτωβριου νοεμβριου δεκεμβριου');
// A number before these is written as digits at any size ("5 pm", "3%").
const AFTER_DIGITS = set('percent % am pm a.m p.m o\'clock euro euros dollars eur usd km kg gb mb ευρω λεπτα ωρες χιλιομετρα κιλα');

// The number that starts at tokens[i] -> { value, end } (end: one past its last token) or null. English and Greek:
// up to 999,999, by the usual grammar ("twenty five", "two hundred and five", "τριακόσια σαράντα δύο", "δύο χιλιάδες").
function numberAt(tokens, i) {
  const b = (j) => j < tokens.length ? bare(tokens[j]) : '';
  const stops = (j) => /[,.;:!?]/.test(trail(tokens[j]));
  // One group 0..999 from j -> [value, next] or null.
  const group = (j) => {
    let v = 0, k = j, any = false;
    const w = () => b(k);
    if (HUNDRED.has(w())) { v = HUNDRED.get(w()); k++; any = true; }
    else if (UNIT.has(w()) && UNIT.get(w()) < 10 && b(k + 1) === 'hundred' && !stops(k)) { v = UNIT.get(w()) * 100; k += 2; any = true; }
    if (any && stops(k - 1)) return [v, k];
    if (any && b(k) === 'and' && (TEN.has(b(k + 1)) || UNIT.has(b(k + 1)))) k++;
    if (TEN.has(w())) {
      v += TEN.get(w()); k++; any = true;
      if (!stops(k - 1) && UNIT.has(w()) && UNIT.get(w()) > 0 && UNIT.get(w()) < 10) { v += UNIT.get(w()); k++; }
    } else if (UNIT.has(w()) && (!any || UNIT.get(w()) > 0)) { v += UNIT.get(w()); k++; any = true; }
    return any ? [v, k] : null;
  };
  // "twenty-five", "twenty‐five": split the hyphen form first.
  const hy = /^(\p{L}+)-(\p{L}+)$/u.exec(tokens[i].replace(/[^\p{L}\p{N}-]+$/u, ''));
  if (hy && TEN.has(bare(hy[1])) && UNIT.has(bare(hy[2])) && UNIT.get(bare(hy[2])) > 0 && UNIT.get(bare(hy[2])) < 10) {
    return { value: TEN.get(bare(hy[1])) + UNIT.get(bare(hy[2])), end: i + 1 };
  }
  if (THOUSAND_EL.has(b(i))) {
    const rest = stops(i) ? null : group(i + 1);
    return rest ? { value: 1000 + rest[0], end: rest[1] } : { value: 1000, end: i + 1 };
  }
  const g = group(i);
  if (!g) return null;
  let [value, end] = g;
  if (!stops(end - 1) && (b(end) === 'thousand' || b(end) === 'χιλιαδες')) {
    value *= 1000; end++;
    const rest = stops(end - 1) ? null : group(end);
    if (rest) [value, end] = [value + rest[0], rest[1]];
    // "two thousand and five": the "and" joins a last group under 100.
    else if (!stops(end - 1) && b(end) === 'and' && !stops(end)) {
      const tail = group(end + 1);
      if (tail && tail[0] < 100) [value, end] = [value + tail[0], tail[1]];
    }
  }
  return { value, end };
}

// English ordinal at tokens[i] ("fifth", "twenty first") -> { value, end } or null.
function ordinalAt(tokens, i) {
  const w = bare(tokens[i] ?? '');
  if (ORD.has(w)) return { value: ORD.get(w), end: i + 1 };
  if (TEN.has(w) && !/[,.;:!?]/.test(trail(tokens[i])) && ORD.has(bare(tokens[i + 1] ?? '')) && ORD.get(bare(tokens[i + 1])) < 10) {
    return { value: TEN.get(w) + ORD.get(bare(tokens[i + 1])), end: i + 2 };
  }
  return null;
}
const suffix = (n) => (n % 100 >= 11 && n % 100 <= 13) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';

// A spoken clock time at tokens[i] -> { text, end } or null. "ten thirty" -> 10:30, "three oh five" -> 3:05 (hour 1 to
// 12, minutes 10 to 59 or "oh" and one digit); Greek "δέκα και μισή" -> 10:30, "δέκα και τέταρτο" -> 10:15, "δέκα παρά
// τέταρτο" -> 9:45 (hour 1 to 23). Not before a unit other than am or pm ("two twenty euros" stays a number).
const CLOCK_AFTER = set('am pm a.m p.m');
function clockAt(tokens, i) {
  const b = (j) => j < tokens.length ? bare(tokens[j]) : '';
  const open = (j) => !/[,.;:!?]/.test(trail(tokens[j]));
  const hour = UNIT.get(b(i));
  if (!hour || !open(i) || /\p{N}/u.test(tokens[i])) return null;
  const time = (h, m, end) => {
    const next = b(end);
    if ((AFTER_DIGITS.has(next) && !CLOCK_AFTER.has(next)) || MONTHS.has(next)) return null;
    return { text: lead(tokens[i]) + `${h}:${String(m).padStart(2, '0')}` + trail(tokens[end - 1]), end };
  };
  if (b(i + 1) === 'και' && open(i + 1) && hour <= 23) {
    if (b(i + 2) === 'μιση') return time(hour, 30, i + 3);
    if (b(i + 2) === 'τεταρτο') return time(hour, 15, i + 3);
  }
  if (b(i + 1) === 'παρα' && open(i + 1) && b(i + 2) === 'τεταρτο' && hour <= 23) return time(hour === 1 ? 12 : hour - 1, 45, i + 3);
  if (hour > 12) return null;
  if ((b(i + 1) === 'oh' || b(i + 1) === 'o') && open(i + 1) && UNIT.get(b(i + 2)) > 0 && UNIT.get(b(i + 2)) < 10) return time(hour, UNIT.get(b(i + 2)), i + 3);
  const min = i + 1 < tokens.length && !/\p{N}/u.test(tokens[i + 1]) ? numberAt(tokens, i + 1) : null;
  if (!min || min.end - i > 3 || min.value < 10 || min.value > 59) return null;
  return time(hour, min.value, min.end);
}

// A year said in two pairs: "nineteen eighty four" -> 1984, "twenty twenty six" -> 2026, "twenty oh five" -> 2005. The
// first pair is 17 to 20 (a clock time takes 1 to 12 first), the second 10 to 99 or "oh" and one digit; not before a unit.
function yearAt(tokens, i) {
  const b = (j) => j < tokens.length ? bare(tokens[j]) : '';
  const open = (j) => !/[,.;:!?]/.test(trail(tokens[j]));
  const hi = UNIT.get(b(i)) ?? TEN.get(b(i));
  if (!(hi >= 17 && hi <= 20) || !open(i) || /\p{N}/u.test(tokens[i]) || i + 1 >= tokens.length || /\p{N}/u.test(tokens[i + 1])) return null;
  let lo, end;
  if ((b(i + 1) === 'oh' || b(i + 1) === 'o') && open(i + 1) && UNIT.get(b(i + 2)) > 0 && UNIT.get(b(i + 2)) < 10) [lo, end] = [UNIT.get(b(i + 2)), i + 3];
  else {
    const n = numberAt(tokens, i + 1);
    if (!n || n.end - i > 3 || n.value < 10 || n.value > 99) return null;
    [lo, end] = [n.value, n.end];
  }
  const next = b(end);
  if (open(end - 1) && (AFTER_DIGITS.has(next) || next === 'hundred' || next === 'thousand' || next === 'percent')) return null;
  return { text: lead(tokens[i]) + (hi * 100 + lo) + trail(tokens[end - 1]), end };
}

// Number words -> digits where it reads naturally: 10 and more, any size before a unit or a month, dates.
function digits(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length;) {
    const prev = bare(out.at(-1) ?? '');
    const clock = clockAt(tokens, i);
    if (clock) { out.push(clock.text); i = clock.end; continue; }
    const year = yearAt(tokens, i);
    if (year) { out.push(year.text); i = year.end; continue; }
    // "March fifth" -> "March 5"; "the fifth of March" -> "the 5th of March"; "πρώτη Μαρτίου" -> "1 Μαρτίου".
    const ord = ordinalAt(tokens, i);
    if (ord && (MONTHS.has(prev) || (bare(tokens[ord.end] ?? '') === 'of' && MONTHS.has(bare(tokens[ord.end + 1] ?? ''))))) {
      const t = tokens[ord.end - 1];
      out.push(lead(tokens[i]) + ord.value + (MONTHS.has(prev) ? '' : suffix(ord.value)) + trail(t));
      i = ord.end; continue;
    }
    if (bare(tokens[i]) === 'πρωτη' && MONTHS.has(bare(tokens[i + 1] ?? ''))) { out.push(lead(tokens[i]) + '1' + trail(tokens[i])); i++; continue; }
    const num = numberAt(tokens, i);
    if (num) {
      const next = bare(tokens[num.end] ?? ''), last = tokens[num.end - 1];
      const percent = next === 'percent' || (next === 'per' && bare(tokens[num.end + 1] ?? '') === 'cent')
        || (next === 'τοις' && bare(tokens[num.end + 1] ?? '') === 'εκατο');
      const many = num.end - i > 1 || num.value >= 10;
      if (percent && !/[,.;:!?]/.test(trail(last))) {
        const pEnd = next === 'percent' ? num.end + 1 : num.end + 2;
        out.push(lead(tokens[i]) + num.value + '%' + trail(tokens[pEnd - 1]));
        i = pEnd; continue;
      }
      if (many || AFTER_DIGITS.has(next) || MONTHS.has(next) || MONTHS.has(prev)) {
        out.push(lead(tokens[i]) + num.value + trail(last));
        i = num.end; continue;
      }
    }
    out.push(tokens[i]); i++;
  }
  return out;
}

// ---- Cleaning ----
// Fillers out; a filler's end punctuation moves to the word before it ("there uh." -> "there."); a filler that opened a
// sentence passes its capital on.
function dropFillers(tokens, R) {
  const out = [];
  let cap = false;
  for (const t of tokens) {
    const b = bare(t);
    if (b && (R.fillers.has(b) || (R.greek && FILLER_RE.test(b)))) {
      const end = /[.?!;…]+$/u.exec(trail(t))?.[0];
      if (end && out.length && !/[.?!;…]$/u.test(out.at(-1))) out[out.length - 1] = out.at(-1).replace(/[,:]+$/u, '') + end;
      if (/^[^\p{L}]*\p{Lu}/u.test(t) && (!out.length || /[.?!…]$/u.test(out.at(-1)))) cap = true;
      continue;
    }
    out.push(cap ? upper(t) : t);
    cap = false;
  }
  return out;
}

// Stutters: "w- what", "I-I", "the the", "να, να", "I want I want to go". A doubled word of DOUBLES ("no, no",
// "πολύ πολύ") stays, and so does a word with a full stop or other end mark between. A number word stays too: "five five
// five" is a phone number, "twenty twenty four" a year.
function dropRepeats(tokens, R) {
  const out = [];
  for (const raw of tokens) {
    const t = raw.replace(/^(\p{L}{1,3})-(\1\p{L}*)/iu, (m, a, b) => /\p{Lu}/u.test(a[0]) ? upper(b) : b);
    const prev = out.at(-1);
    if (prev && /^\p{L}{1,3}-$/u.test(prev) && bare(t).startsWith(bare(prev))) { out[out.length - 1] = t; continue; }
    const b = bare(t);
    // "new line line two": the first "line" ends a spoken command, so the second is a word.
    const said = (R.spokenEnd.get(b) ?? []).some(([w]) => w.slice(0, -1).every((x, k) => bare(out[out.length - w.length + k] ?? '') === x));
    if (prev && b && !said && /^,?$/.test(trail(prev)) && bare(prev) === b && !R.doubles.has(b) && kind(b) !== 'num') {
      out[out.length - 1] = prev.slice(0, prev.length - trail(prev).length) + trail(t);
      continue;
    }
    // Two words said twice.
    const n = out.length;
    if (n >= 3 && b === bare(out[n - 2]) && bare(out[n - 3]) === bare(out[n - 1]) && !trail(out[n - 3]) && !trail(out[n - 2])
      && !trail(out[n - 1]) && b !== bare(out[n - 1]) && kind(b) !== 'num' && kind(bare(out[n - 1])) !== 'num') {
      // out: [.. A B A] + B -> [.. A B]
      out.pop();
      out[n - 2] = out[n - 2] + trail(t);
      continue;
    }
    out.push(t);
  }
  return out;
}

const kind = (w) => /^\p{N}/u.test(w) || UNIT.has(w) || TEN.has(w) || HUNDRED.has(w) ? 'num' : MONTHS.has(w) ? 'month'
  : /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|tonight|yesterday|δευτερα|τριτη|τεταρτη|πεμπτη|παρασκευη|σαββατο|κυριακη|σημερα|αυριο|χθες|χτες|αποψε)$/u.test(w) ? 'day' : null;

// "on Thursday, no wait, Friday" -> "on Friday". Only clear cases: words on both sides of the marker, inside one
// sentence, and a clear place to cut (the same word again, the same kind of word, the same last word, or one short
// word). Else the words stay.
function corrections(tokens, R) {
  for (let round = 0; round < 3; round++) {
    const b = tokens.map(bare);
    let at = -1, len = 0;
    for (let i = 1; i < b.length && at < 0; i++) {
      for (const m of R.markersAt.get(b[i]) ?? []) if (m.every((w, k) => b[i + k] === w) && i + m.length < b.length) { at = i; len = m.length; break; }
    }
    if (at < 0) return tokens;
    let start = 0;
    for (let i = 0; i < at; i++) if (/[.?!…]/u.test(trail(tokens[i]))) start = i + 1;
    const left = tokens.slice(start, at), right = tokens.slice(at + len);
    if (!left.length) return tokens;
    let chunk = right.findIndex((t) => /[,.;:!?]/.test(trail(t)));
    chunk = chunk < 0 ? right.length : chunk + 1;
    const lb = left.map(bare), r0 = bare(right[0]), back = Math.max(0, lb.length - 6);
    let cut = -1;
    for (let i = lb.length - 1; i >= back && cut < 0; i--) if (lb[i] === r0) cut = i;
    // The same kind of word: "tomorrow, or rather on Monday", "at five pm, no wait, six pm".
    const rk = right.slice(0, chunk).map(bare).map(kind).find(Boolean);
    for (let i = lb.length - 1; i >= Math.max(0, lb.length - 4) && cut < 0; i--) if (rk && kind(lb[i]) === rk) cut = i;
    if (cut < 0 && chunk <= lb.length && bare(right[chunk - 1]) === lb.at(-1)) cut = lb.length - chunk;
    if (cut < 0 && chunk <= 2 && lb.length > chunk) cut = lb.length - chunk;
    if (cut < 0) return tokens;
    const kept = left.slice(0, cut), first = right[0];
    // A cut at the start of the sentence gives the new first word its capital.
    const fixed = cut === 0 && /^[^\p{L}]*\p{Lu}/u.test(left[0]) ? upper(first) : first;
    if (kept.length) kept[kept.length - 1] = kept.at(-1).replace(/[,;:]+$/u, '');
    tokens = [...tokens.slice(0, start), ...kept, fixed, ...right.slice(1)];
  }
  return tokens;
}

// ---- Layout ----
// Tokens -> text with spoken punctuation and layout applied. `capAll`: capitals after a sentence end and a new line.
// French puts a no-break space before ? ! : ; (the mark never starts a line).
function layout(tokens, { capAll, before, R }) {
  let out = '', cap = false, quote = null;
  const glue = (w) => {
    if (quote) { w = (quote === '«' ? '«' : '"') + w; quote = quote === '«' ? 'open«' : 'open"'; }
    if (cap) { w = upper(w); cap = false; }
    if (R.french) w = w.replace(/(?<=[\p{L}\p{N}»"])([?!:;]+)$/u, '\u00a0$1');
    const tight = w.startsWith(WJ) || (!R.spaced && CJK_END.test(out));
    if (R.french && /^[?!:;]/.test(w)) out = out.replace(/[ \t]+$/, '') + (out ? '\u00a0' : '') + w;
    else out += out && !tight && !/[\s]$/.test(out) && !/^[,.;:!?…)\]}»]/u.test(w) ? ' ' + w : w;
  };
  const punct = (p) => {
    out = out.replace(/[ \t\u00a0]+$/, '');
    if (ENDS.test(out) && p !== '\n') out = out.replace(SOFT, '').replace(FULL, p === '.' ? '$&' : '');
    const g = (out || before).slice(-30), greekQ = R.greek && p === '?' && greek(g);
    out += (R.french && out && '?!:;'.includes(p) ? '\u00a0' : '') + (greekQ ? ';' : R.marks[p] ?? p);
    if (capAll && (/[.!?]/.test(p) || (p === ';' && R.greek && greek(g)))) cap = true;
  };
  const br = (n) => { out = out.replace(/[ \t]+$/, '') + n; if (capAll) cap = true; };
  let lastOpen = '"';
  for (let i = 0; i < tokens.length; i++) {
    let hit = null;
    for (const [words, what] of R.spokenAt.get(bare(tokens[i])) ?? []) {
      if (!words.every((w, k) => bare(tokens[i + k] ?? '') === w)) continue;
      const prev = bare(tokens[i - 1] ?? ''), next = bare(tokens[i + words.length] ?? '');
      // Without spaces the article is the end of the text before ("这个逗号").
      const article = R.spaced ? R.articles.has(prev) : [...R.articles].some((a) => prev.endsWith(a));
      if (words.length === 1 && R.guarded.has(words[0]) && (article || next === 'of' || next === 'του' || next === 'της')) break;
      hit = [words.length, what];
      break;
    }
    if (!hit) { glue(tokens[i]); continue; }
    const [n, what] = hit;
    i += n - 1;
    if (what === '\n' || what === '\n\n') br(what);
    else if (what === 'bullet') {
      if (out || (before && !before.endsWith('\n'))) br('\n');
      out += '- ';
      cap = capAll;
    } else if (what === 'open') {
      lastOpen = greek(tokens.slice(i + 1, i + 3).join(' ')) ? '«' : '"';
      quote = lastOpen;
    } else if (what === 'close') {
      out = out.replace(/[ \t]+$/, '') + (lastOpen === '«' ? '»' : '"');
    } else punct(what);
  }
  return out.replaceAll(WJ, '');
}

// ---- Styles by focused app ----
const TERMINALS = /^(foot|footclient|kitty|alacritty|wezterm|org\.wezfurlong\.wezterm|ghostty|com\.mitchellh\.ghostty|konsole|xterm|urxvt|st|tilix|terminator|org\.gnome\.terminal|gnome-terminal(-server)?|org\.gnome\.console|kgx|xfce4-terminal|windowsterminal|windows terminal|wt|cmd|powershell|pwsh|conhost|iterm2?|terminal|com\.apple\.terminal|warp|tabby|hyper)$/;
const EDITORS = /^(code|code-oss|vscodium|codium|visual studio code|cursor|zed|dev\.zed\.zed|sublime_text|subl|neovide|gvim|emacs|jetbrains-.+|idea(64)?|pycharm(64)?|webstorm(64)?|goland(64)?|clion(64)?|rider(64)?|phpstorm(64)?|rubymine(64)?|datagrip(64)?|android-studio|android studio|intellij idea.*|pycharm.*|webstorm.*|devenv|xcode)$/;
const EMAIL_APPS = /^(thunderbird|org\.mozilla\.thunderbird|thunderbird-esr|outlook|olk|microsoft outlook|mail|com\.apple\.mail|evolution|org\.gnome\.evolution|geary|org\.gnome\.geary|betterbird)$/;
const CHAT_APPS = /^(slack|com\.slack\.slack|discord|vesktop|whatsapp|whatsapp-for-linux|zapzap|telegram|telegram-desktop|org\.telegram\.desktop|telegramdesktop|messenger|caprine|signal|signal-desktop|org\.signal\.signal|element|teams|ms-teams)$/;
// A web app in a browser shows its name at the start or the end of the title ("Inbox - me@x - Gmail", "(2) WhatsApp").
const site = (names) => new RegExp(`^(?:\\(\\d+\\)\\s*)?(?:${names})\\b|[-|–—•]\\s*(?:${names})\\s*$`, 'i');
const EMAIL_SITES = site('gmail|outlook|thunderbird');
const CHAT_SITES = site('slack|discord|whatsapp|telegram(?: web)?|messenger');

// { app, title } of the focused window -> 'literal' (terminals and code editors), 'email', 'chat' or 'default'.
export function appStyle(focus) {
  const app = typeof focus?.app === 'string' ? focus.app.trim().toLowerCase().replace(/\.(exe|app)$/, '').slice(0, 200) : '';
  const title = typeof focus?.title === 'string' ? focus.title.trim().slice(0, 300) : '';
  if (TERMINALS.test(app) || EDITORS.test(app)) return 'literal';
  if (EMAIL_APPS.test(app) || EMAIL_SITES.test(title)) return 'email';
  if (CHAT_APPS.test(app) || CHAT_SITES.test(title)) return 'chat';
  return 'default';
}

// ---- The function ----
// One final part -> { command: 'erase' | 'undo' } or { text }. Context: style (verbatim, clean, polish), the focused
// app ({ app, title }), `before`, the end of what Pilot typed earlier in this listen session (spacing and capitals), and
// lang, the language of the part ("mix" or a code of src/lang: its fillers, spoken marks and their glyphs).
// The text has its leading space when it follows earlier text; "" means nothing to type.
export function dictate(text, { style = 'clean', focus = null, before = '', lang = 'mix' } = {}) {
  if (typeof text !== 'string') throw new TypeError('The dictated text must be a string.');
  if (!STYLES.includes(style)) throw new TypeError(`The dictation style must be one of: ${STYLES.join(', ')}.`);
  before = typeof before === 'string' ? before.slice(-200) : '';
  const clean = text.slice(0, MAX_IN).normalize('NFC').replace(TAGS, ' ').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  let tokens = clean.split(/\s+/).filter(Boolean);
  if (!tokens.some((t) => /[\p{L}\p{N}]/u.test(t))) return { text: '' };
  const R = rules(lang);
  const command = commandOf(tokens.map(bare).filter(Boolean), R);
  if (command) return { command };
  const app = appStyle(focus);
  if (style === 'verbatim') return { text: join(tokens.join(' '), before, R) };
  if (R.inside) tokens = tokens.flatMap((t) => t.split(R.inside).filter(Boolean).map((x, i) => (i ? WJ + x : x)));
  // Chat and code have no closing full stop the recogniser added; a spoken "period" still gives one.
  if ((app === 'chat' || app === 'literal') && tokens.length && /[^.]\.$/u.test(tokens.at(-1))) tokens[tokens.length - 1] = tokens.at(-1).slice(0, -1);
  if (app === 'literal' && tokens.length) tokens[0] = lower(tokens[0]);
  tokens = digits(corrections(dropRepeats(dropFillers(tokens, R), R), R));
  if (!tokens.length) return { text: '' };
  let out = layout(tokens, { capAll: app !== 'literal', before, R });
  const start = !before || SENTENCE_END.test(before) || /\n\s*$/u.test(before) || (/;\s*$/.test(before) && greek(before.slice(-30)));
  if (app === 'email') {
    if (start) out = upper(out);
    if (/[\p{L}\p{N}"»)]$/u.test(out)) out += R.marks['.'] ?? '.';
  } else if (app !== 'literal' && start && before) out = upper(out);
  return { text: join(out, before, R) };
}

// One space between this part and the earlier text, none after a new line or before punctuation, and none in Chinese
// and Japanese text.
function join(out, before, R) {
  if (!out) return '';
  const tight = !R.spaced && (CJK_END.test(before) || /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(out));
  return before && !tight && !/\s$/.test(before) && !/^[\s,.;:!?…)\]}»，。？！：；、]/u.test(out) ? ' ' + out : out;
}

// ---- Polish: a grammar-only rewrite by the signed-in agent ----
const POLISH_RULES = 'Correct the grammar, spelling and punctuation of the dictated text below. Keep its language, its words '
  + 'where they are correct, and its meaning. Do not add, answer, explain or translate anything. Reply with the corrected text only.';

// complete({ system, text, signal }) -> the provider's one-shot answer (a string). Resolves to the polished text, or
// null when the provider is missing, fails, is late (budget ms), or changes more than grammar (other script, length).
export async function polish(text, { complete, ms = POLISH_MS } = {}) {
  if (typeof complete !== 'function' || typeof text !== 'string' || !text.trim()) return null;
  const ctl = new AbortController();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => { ctl.abort(); resolve(null); }, ms); });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => complete({ system: POLISH_RULES, text: text.trim(), signal: ctl.signal })), late]);
    return checked(text.trim(), answer);
  } catch { return null; } finally { clearTimeout(timer); }
}

// The answer is taken only when it is plausibly the same text, corrected.
function checked(input, answer) {
  if (typeof answer !== 'string') return null;
  const out = answer.trim().replace(/^(["“«])([\s\S]*)(["”»])$/u, (m, a, body) => input.startsWith(a) ? m : body).trim();
  const words = (s) => s.split(/\s+/).filter(Boolean).length;
  const n = words(input), m = words(out);
  if (!out || out.length > input.length * 1.5 + 20 || m > n * 1.5 + 2 || m < n * 0.6 - 1) return null;
  if (greek(input) !== greek(out) || (!input.includes('\n') && out.includes('\n'))) return null;
  return out;
}

// ---- The session: what Pilot typed since the mic started, for spacing and the edit commands ----
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const count = (s) => { let n = 0; for (const _ of graphemes.segment(s)) n++; return n; };

// Text -> writer steps: text runs and a key per new line (chat apps take Shift+Return: Return sends the message).
function steps(text, style) {
  const out = [], lines = text.split('\n');
  lines.forEach((line, i) => {
    if (i) out.push({ key: style === 'chat' ? 'shift+Return' : 'Return' });
    if (line) out.push({ text: line });
  });
  return out;
}

// write(text) types into the focused window; press(combos) presses keys there (null when the platform cannot);
// focus() -> { app, title } or null; complete: the provider's one-shot call for "polish".
export function createDictation() {
  let parts = [], erased = null;
  const before = () => parts.map((p) => p.text).join('').slice(-200);

  async function typeRun(text, style, { write, press }) {
    let typed = '';
    try {
      for (const s of steps(text, style)) {
        if (s.text) { await write(s.text); typed += s.text; }
        else if (press) { await press([s.key]); typed += '\n'; }
        else { await write('\n'); typed += '\n'; }
      }
    } finally {
      // What reached the window is what a later "delete that" removes, also after a failure half way.
      if (typed) { parts.push({ text: typed, chars: count(typed) }); if (parts.length > KEEP_PARTS) parts.shift(); }
    }
    return typed;
  }

  async function erase(part, press) {
    if (!press) throw new Error('Pilot cannot press keys in your window on this computer, so it did not delete the text.');
    await press(Array(part.chars).fill('BackSpace'));
  }

  // One final part -> { typed, deleted } (the text written and the text removed; "" when none).
  async function run(text, { style = 'clean', lang = 'mix', write, press = null, focus = null, complete = null, polishMs = POLISH_MS } = {}) {
    if (typeof write !== 'function') throw new TypeError('write must be a function.');
    let where = null;
    if (typeof focus === 'function') {
      // The focused app decides the style; a slow or failing answer means the default style.
      let t;
      where = await Promise.race([Promise.resolve().then(focus).catch(() => null), new Promise((r) => { t = setTimeout(() => r(null), 250); })]);
      clearTimeout(t);
    }
    const plan = dictate(text, { style, focus: where, before: before(), lang });
    const app = appStyle(where);
    if (plan.command === 'erase' || (plan.command === 'undo' && !erased)) {
      const last = parts.at(-1);
      if (!last) return { typed: '', deleted: '' };
      await erase(last, press);
      parts.pop();
      erased = last;
      return { typed: '', deleted: last.text };
    }
    if (plan.command === 'undo') {
      const back = erased;
      erased = null;
      return { typed: await typeRun(back.text, app, { write, press }), deleted: '' };
    }
    let out = plan.text;
    if (style === 'polish' && out.trim() && app !== 'literal') {
      const space = /^\s*/.exec(out)[0];
      const better = await polish(out, { complete, ms: polishMs });
      if (better) out = space + better;
    }
    if (!out) return { typed: '', deleted: '' };
    erased = null;
    return { typed: await typeRun(out, app, { write, press }), deleted: '' };
  }

  return { run, reset() { parts = []; erased = null; }, get before() { return before(); } };
}
