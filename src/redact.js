// Redact: find secrets in text and mask them before the text is stored, shown or sent to the model.
// Ported from freefall src/freefall/redact.py (MIT): token shapes, auth headers, URL credentials, the generic
// high-entropy check. Added for Pilot: passwords in "password: x" forms, cards (Luhn), IBANs (mod 97), private keys,
// email and password pairs, Greek AFM (with its label) and AMKA (birth date and Luhn).
// Low false positives come first: normal Greek and English text must pass unchanged (test/redact.test.js).

export const MARK = '[redacted]';
// Text longer than this is cut first: page snapshots are at most 12,000 chars, and a whole error body must not cost time.
export const MAX_SCAN = 64 * 1024;
const MIN_EXTRA = 3; // a shorter known secret would mask ordinary letters

const AUTH_SCHEMES = '(?:Token|ApiKey|API-Key|OAuth|Digest|Negotiate|Hawk|Mutual|HOBA|MAC|HMAC|AWS4-HMAC-SHA256|SCRAM-SHA-[0-9]+)';

// [pattern, replacement]. A replacement keeps the label ($1) and masks the value.
const PATTERNS = [
  // PEM and PGP private keys, whole (an unterminated block runs to the end of the text).
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g, MARK],
  // Authorization: Bearer <token>, Basic <token>
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${MARK}`],
  [new RegExp(`(authorization"?\\s*[:=]\\s*"?${AUTH_SCHEMES}\\s+)[^\\s"',;&}]{6,}`, 'gi'), `$1${MARK}`],
  // An unknown scheme cannot be told from its token, so nothing of the value stays.
  [new RegExp(`(authorization"?\\s*[:=]\\s*"?)(?!\\s*(?:(?:Bearer|Basic|${AUTH_SCHEMES})\\b|\\[redacted\\]))[^\\r\\n"']+`, 'gi'), `$1${MARK}`],
  // ?key=, &access_token=, signed URL signatures (anyone with a signed URL can use it until it expires).
  [/([?&;#](?:key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential)=)[^&\s"'<>#]+/gi, `$1${MARK}`],
  // Labelled values: api_key: x, "client_secret": "x", aws_secret_access_key = x, Authorization: <raw token>.
  [new RegExp(`((?:x-goog-api-key|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|aws[_-]?secret[_-]?access[_-]?key|private[_-]?key|auth[_-]?token|authorization)"?\\s*[:=]\\s*"?)(?!Bearer\\b|Basic\\b|${AUTH_SCHEMES}\\b|\\[redacted\\])[^\\s"',;&}]{6,}`, 'gi'), `$1${MARK}`],
  [/(\b(?:signature|accountkey|sharedaccesskey|sharedaccesssignature)"?\s*=\s*"?)[^\s"',;&}]{6,}/gi, `$1${MARK}`],
  // Known key shapes. DeepSeek (sk- and 32 hex) and OpenRouter (sk-or-v1-) are sk- keys; Groq gsk_, xAI xai-, Together
  // tgp_v1_; Mistral keys (32 letters and digits, no prefix) fall to the random-token check at the end.
  [/\bsk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}/g, MARK], // Anthropic, OpenAI, OpenRouter
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, MARK], // Stripe
  [/\b(?:whsec|sk|xi)_[A-Za-z0-9]{24,}/g, MARK], // Stripe webhook secret, ElevenLabs
  [/\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{22,}/g, MARK], // GitHub
  [/\bglpat-[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{36}\b|\bhf_[A-Za-z0-9]{30,}|\bgsk_[A-Za-z0-9]{20,}|\bxai-[A-Za-z0-9]{20,}|\btgp_v1_[A-Za-z0-9_-]{20,}|\bvck_[A-Za-z0-9_-]{16,}/g, MARK],
  [/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, MARK], // AWS access key id
  [/\bxox[a-z]-[A-Za-z0-9-]{8,}|\bxapp-[A-Za-z0-9-]{8,}/g, MARK], // Slack (bot, user, app, client xoxc, refresh xoxe)
  [/\bhooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]+/g, `hooks.slack.com/${MARK}`],
  [/\bAIza[0-9A-Za-z_-]{30,}|\bya29\.[0-9A-Za-z_-]{20,}|\bGOCSPX-[0-9A-Za-z_-]{20,}/g, MARK], // Google
  [/\bpc_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, MARK], // Pilot Cloud device token
  [/\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}\b|\bdo[por]_v1_[a-f0-9]{64}\b/g, MARK], // Shopify, DigitalOcean
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g, MARK], // Telegram bot token
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, MARK], // JWT
  // A command line flag with a secret value: --password x, -token=x (the confirm pill shows the command).
  // An environment line: SECRET=x, DB_TOKEN="x", STRIPE_SECRET_KEY: x (upper case names, as in .env files).
  [/(\b(?:[A-Z][A-Z0-9]*_)*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|APIKEY|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)(?:_[A-Z0-9]+)*["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"']{4,}/g, `$1${MARK}`],
  [/((?<![\w-])--?(?:password|passwd|pwd|pass|token|secret|api[_-]?key|access[_-]?token|auth[_-]?token)(?:=|\s+))(?!\[redacted\])[^\s'"]+/gi, `$1${MARK}`],
];

// user:password@host in a URL: scrub from :// to the last @ of the token (the password may hold @).
function urlCredentials(text) {
  if (!text.includes('://')) return text;
  return text.replace(/\S+/g, (tok) => {
    const start = tok.indexOf('://'), at = tok.lastIndexOf('@');
    if (start < 0 || at <= start + 3) return tok;
    // medium.com/@name is a path, not a login: a "/" before the @ counts only after a ":" (user:pa/ss@host).
    const auth = tok.slice(start + 3, at), slash = auth.indexOf('/');
    return slash < 0 || auth.slice(0, slash).includes(':') ? `${tok.slice(0, start)}://${MARK}${tok.slice(at)}` : tok;
  });
}

// ---- numbers with a check digit ----

const digitsOf = (s) => s.replace(/[ -]/g, '');
function luhn(d) {
  let sum = 0;
  for (let i = d.length - 1, alt = false; i >= 0; i--, alt = !alt) {
    let n = d.charCodeAt(i) - 48;
    if (alt && (n *= 2) > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

// A card number: 13 to 19 digits in one style of groups (none, spaces or dashes), a card brand's first digit, Luhn.
const CARD = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
// Visa, Mastercard, Amex, Discover, JCB, Diners: a 13-digit EAN of Greece (520) is none of them.
const BRAND = /^(?:4|5[1-5]|2[2-7]|3[47]|35|30[0-5]|36|38|6(?:011|5|4[4-9]))/;
function card(m) {
  const d = digitsOf(m), seps = new Set(m.match(/[ -]/g) ?? []);
  if (d.length < 13 || seps.size > 1 || !BRAND.test(d) || /^(\d)\1+$/.test(d)) return m;
  // Grouped: every group is 4 digits but the last (Amex 4-6-5 too).
  if (seps.size && !/^\d{4}(?:[ -]\d{4})*(?:[ -]\d{1,4})?$/.test(m) && !/^\d{4}[ -]\d{6}[ -]\d{4,5}$/.test(m)) return m;
  return luhn(d) ? MARK : m;
}

// IBAN lengths of SEPA and a few more countries; another country needs 15 to 34 chars.
const IBAN_LEN = { AD: 24, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27,
  GB: 22, GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MT: 31, NL: 18, NO: 15,
  PL: 28, PT: 25, RO: 24, SE: 24, SI: 19, SK: 24, SM: 27, TR: 26, AL: 28, AE: 23, SA: 24, IL: 23, UA: 29, RS: 22 };
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
function iban(m) {
  const all = m.replace(/ /g, ''), want = IBAN_LEN[all.slice(0, 2)];
  if (want ? all.length < want : all.length < 15 || all.length > 34) return m;
  // A capital word after it may join the match ("GR16 ... 695 THEN"): check the country's length only.
  let end = m.length;
  if (want && all.length > want) for (let i = 0, n = 0; i < m.length; i++) if (m[i] !== ' ' && ++n === want) { end = i + 1; break; }
  const s = m.slice(0, end).replace(/ /g, ''), r = s.slice(4) + s.slice(0, 4);
  let rest = 0;
  for (const c of r) {
    const v = c <= '9' ? c : String(c.charCodeAt(0) - 55);
    for (const x of v) rest = (rest * 10 + (x.charCodeAt(0) - 48)) % 97;
  }
  return rest === 1 ? MARK + m.slice(end) : m;
}

// Greek AFM: 9 digits after its label, with a valid check digit (the label keeps phone and order numbers out).
const AFM = /((?<![\p{L}\p{N}])(?:Α\.?Φ\.?Μ|AFM|VAT(?: (?:no|number))?|TIN)(?![\p{L}])\.?\s*(?::|=|είναι|is)?\s*(?:EL|GR)?\s*)(\d{9})(?!\d)/giu;
function afmOk(d) {
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += (d.charCodeAt(i) - 48) * 2 ** (8 - i);
  return d !== '000000000' && (sum % 11) % 10 === d.charCodeAt(8) - 48;
}
// Greek AMKA: 11 digits, the first 6 a birth date DDMMYY, Luhn valid.
const AMKA = /(?<![\d.,/-])\d{11}(?![\d.,/-]\d|\d)/g;
function amka(m) {
  const dd = +m.slice(0, 2), mm = +m.slice(2, 4);
  return dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 && luhn(m) ? MARK : m;
}

// ---- passwords ----

// The words for a password, a PIN, a key and a token in the languages of Pilot (src/lang/). Chinese, Japanese and Korean
// put no space before a word, so their words match after any letter.
const SECRET_LABELS = {
  en: 'password|passwd|passphrase|pwd|pass ?code|pin(?: code)?|wi-?fi password|token|secret key|api key|access key',
  el: 'κωδικ[οό]ς? πρ[οό]σβασης|κωδικ[οό]ς? μου|κωδικ[οό]ς|συνθηματικ[οό](?: μου)?|κλειδ[ιί]|pin',
  de: 'passwort|kennwort|zugangscode|schlüssel|pin(?:-code)?|token',
  fr: 'mot de passe|code pin|code secret|clé|jeton',
  es: 'contraseña|clave|código pin|pin|token',
  it: 'parola d\'ordine|chiave|codice pin',
  pt: 'senha|palavra-passe|chave|código pin',
  nl: 'wachtwoord|sleutel|pincode',
  pl: 'hasło|klucz|kod pin',
  tr: 'şifre|parola|anahtar|pin kodu',
  ru: 'пароль|ключ|пин(?:-код)?|токен',
  uk: 'пароль|ключ|пін(?:-код)?|токен',
  ar: 'كلمة المرور|كلمة السر|مفتاح|رمز pin|الرمز السري',
  hi: 'पासवर्ड|पिन|कुंजी|टोकन',
};
const CJK_LABELS = '密码|密碼|口令|密钥|密鑰|令牌|パスワード|暗証番号|トークン|비밀번호|암호|토큰';
const PW_LABEL = `(?:${Object.values(SECRET_LABELS).join('|')})`;
// The value: one word, without a sentence end after it.
const PW_VALUE = '([^\\s"\'<>]+?)(?=[.,;)]*(?:\\s|$|["\'<]))';
// "password: x", "password = x", "\"password\": \"x\"": always a value.
const PW_SET = new RegExp(`((?:(?<![\\p{L}])${PW_LABEL}|${CJK_LABELS})"?[ \\t]*[:=：][ \\t]*"?)${PW_VALUE}`, 'giu');
// "my password is x", "ο κωδικός μου είναι x": a value only when it does not read as a word (a digit, a sign or a capital
// inside), so "the password is wrong" stays.
const PW_IS = new RegExp(`((?<![\\p{L}])${PW_LABEL}[ \\t]+(?:is|was|ε[ιί]ναι|ήταν|ηταν)[ \\t]+)${PW_VALUE}`, 'giu');
const notWord = (v) => /[^\p{L}]/u.test(v) || /\p{Lu}/u.test(v.slice(1));
// user@host.tld:secret, or an email then "password x" / "pass: x". The look-behind starts a match only at the start of a
// word: else a long run of letters is scanned once per start position.
const EMAIL = '(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}';
const EMAIL_PAIR = new RegExp(`(${EMAIL}(?::|,?\\s+(?:and |with |και |με )?(?:password|pass|pwd|κωδικ[οό]ς?|συνθηματικ[οό])\\s*[:=]?\\s*))${PW_VALUE}`, 'giu');

// Ids a user quotes to support (req_..., gen-..., the value after "request id" or "trace id"): never secrets.
const SUPPORT_ID = /^(?:req_|gen-)[A-Za-z0-9]/i;
const ID_LABEL = /\b(?:request[\s_-]?id|cf[\s_-]?ray|trace[\s_-]?id|trace|correlation[\s_-]?id)["']?\s*(?:[:=]|is)?\s*["'`(]?\s*$/i;
const KEYISH = /(?<![A-Za-z0-9_\-*+/=])[A-Za-z0-9_\-*+/=]{12,}(?![A-Za-z0-9_\-*+/=])/g;

// A piece of a token (between - _ * + / =) that reads as the random part of a key: long, letters and digits mixed,
// many distinct characters. Words, numbers, dates, UUID groups, model ids and lowercase hex hashes never do.
function looksRandom(p) {
  if (p.length < 16 || /^[0-9a-f]+$/.test(p) || /^[0-9A-F]+$/.test(p)) return false;
  let digits = 0, letters = 0;
  for (const c of p) { if (c >= '0' && c <= '9') digits++; else if (/[A-Za-z]/.test(c)) letters++; }
  return digits >= 2 && letters >= 2 && new Set(p).size >= 10;
}
// A run with + / = that reads as one base64 secret: random, and the kind of char (lower, upper, digit) changes often.
function looksBase64(run) {
  const c = run.replace(/[^A-Za-z0-9]/g, '');
  if (c.length < 20 || !looksRandom(c)) return false;
  const kind = (x) => (x <= '9' ? 'd' : x <= 'Z' ? 'u' : 'l');
  let switches = 0;
  for (let i = 1; i < c.length; i++) if (kind(c[i]) !== kind(c[i - 1])) switches++;
  return switches >= 0.3 * c.length;
}
function keyish(run, offset, text) {
  if (SUPPORT_ID.test(run) || ID_LABEL.test(text.slice(Math.max(0, offset - 40), offset))) return run;
  if (run.includes('****') && /[A-Za-z0-9]/.test(run)) return MARK; // a masked key still names it
  if (run.split(/[-_*+/=]/).some(looksRandom)) return MARK;
  if (/[+/=]/.test(run) && looksBase64(run)) return MARK;
  return run;
}

// `text` with secrets masked as [redacted]. extra: known secret values (a token, a typed password) masked wherever
// they show. Not a string -> returned as it is.
export function redact(text, extra = []) {
  if (typeof text !== 'string' || !text) return text;
  let t = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  // Longest first: a short value that prefixes a longer one would leave its tail.
  const known = [...new Set(extra)].filter((v) => typeof v === 'string' && v.length >= MIN_EXTRA).sort((a, b) => b.length - a.length);
  for (const v of known) if (t.includes(v)) t = t.split(v).join(MARK);
  t = urlCredentials(t);
  for (const [re, to] of PATTERNS) t = t.replace(re, to);
  t = t.replace(EMAIL_PAIR, (_, label) => label + MARK);
  t = t.replace(PW_SET, (_, label) => label + MARK);
  t = t.replace(PW_IS, (all, label, v) => (notWord(v) ? label + MARK : all));
  t = t.replace(CARD, card);
  t = t.replace(IBAN, iban);
  t = t.replace(AFM, (all, label, d) => (afmOk(d) ? label + MARK : all));
  t = t.replace(AMKA, amka);
  return t.replace(KEYISH, keyish);
}

// `value` with every string inside it redacted (arrays and plain objects; keys stay).
export function redactDeep(value, extra = []) {
  if (typeof value === 'string') return redact(value, extra);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, extra));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, extra)]));
  }
  return value;
}

// The first words of a web tool result after it typed into a password field: memory.js hides the typed text of that step.
export const SECRET_TYPED = 'Typed into a password field. Its value stays hidden.';
