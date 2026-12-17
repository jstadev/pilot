// Parakeet v3's token table has σ but no final ς. Only restore unambiguous forms.
// Do not append ς to arbitrary verbs, articles, names or quoted Latin terms.
export function greekEndings(text) {
  return text.replace(/<unk>/g, '')
    .replace(/(?<!\p{L})(στι|εντό|εκτό|επίση|καθώ|όπω|χωρί|αμέσω|μήπω)(?!\p{L})/giu, '$1ς')
    .replace(/(?<!\p{L})(όλε) (τι) (\p{Script=Greek}{3,}ε)(?!\p{L})/giu, '$1ς $2ς $3ς')
    .replace(/(\p{Script=Greek})σ(?!\p{L})/gu, '$1ς');
}

const technology = new Map(Object.entries({
  ακαουντ: 'account', ακκαουντ: 'account', μπακαπ: 'backup', μπραουζερ: 'browser',
  νταουνλοαντ: 'download', νταουνλοντ: 'download', ιμειλ: 'email', ημειλ: 'email',
  λινκ: 'link', λογκιν: 'login', μαρκετινγκ: 'marketing', ονλαιν: 'online',
  ποδκαστ: 'podcast', σλακ: 'Slack', τσατ: 'chat', απλοουντ: 'upload', βιντεο: 'video',
}));

export function mixedText(text) {
  if (!/\p{Script=Latin}/u.test(text)) return text;
  return text.replace(/(?<![\p{L}\p{N}_/.@])\p{Script=Greek}+(?![\p{L}\p{N}_/@]|\.\p{L})/gu, (word) => {
    const key = word.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
    return technology.get(key) || word;
  });
}

// Whisper writes subtitle credits from its training data on silence or noise ("Υπότιτλοι AUTHORWAVE"). Remove them
// anywhere in the text; drop the end-of-video phrases only when they are the whole text.
const CREDITS = /[\s(]*(?:υπ[οό]τιτλοι|subtitles)\s+(?:(?:by|από)\s+(?:the\s+)?)?(?:authorwave|amara\.org(?:\s+community)?)[).!]*/giu;
const WHOLE = new Set(['thanks for watching', 'thank you for watching', 'ευχαριστω για την παρακολουθηση',
  'ευχαριστουμε για την παρακολουθηση', 'ευχαριστω πολυ για την παρακολουθηση', 'ευχαριστουμε πολυ για την παρακολουθηση']);
export function phantom(text) {
  const folded = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[.!\s]+$/u, '').trim();
  if (WHOLE.has(folded)) return '';
  return text.replace(CREDITS, '').replace(/\s{2,}/g, ' ').trim();
}
