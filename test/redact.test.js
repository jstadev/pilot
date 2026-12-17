import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDeep, MARK, MAX_SCAN } from '../src/redact.js';

// Test values are built from pieces, so no file holds a real-looking key a scanner would flag.
const rnd = (n, abc = 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF0') => Array.from({ length: n }, (_, i) => abc[(i * 7 + n) % abc.length]).join('');
const luhnDigit = (body) => {
  let sum = 0;
  for (let i = body.length - 1, alt = true; i >= 0; i--, alt = !alt) { let n = +body[i]; if (alt && (n *= 2) > 9) n -= 9; sum += n; }
  return String((10 - (sum % 10)) % 10);
};
const afm = (eight) => { let s = 0; for (let i = 0; i < 8; i++) s += +eight[i] * 2 ** (8 - i); return eight + ((s % 11) % 10); };
const amka = (ten) => ten + luhnDigit(ten);

// [text, the secret part that must be gone]
const SECRETS = [
  [`key sk-ant-api03-${rnd(40)}`, `sk-ant-api03-${rnd(40)}`],
  [`OPENAI_API_KEY=sk-proj-${rnd(48)}`, rnd(48)],
  [`use sk-${rnd(32)} please`, `sk-${rnd(32)}`],
  [`openrouter sk-or-v1-${rnd(40)}`, rnd(40)],
  [`google AIza${rnd(35)}`, `AIza${rnd(35)}`],
  [`oauth ya29.${rnd(40)}`, rnd(40)],
  [`client GOCSPX-${rnd(28)}`, rnd(28)],
  [`gh token ghp_${rnd(36)}`, `ghp_${rnd(36)}`],
  [`server ghs_${rnd(36)}`, rnd(36)],
  [`fine grained github_pat_${rnd(22)}_${rnd(59)}`, rnd(59)],
  [`gitlab glpat-${rnd(20)}`, rnd(20)],
  [`npm npm_${rnd(36)}`, rnd(36)],
  [`hf hf_${rnd(34)}`, rnd(34)],
  [`groq gsk_${rnd(52)}`, rnd(52)],
  [`aws AKIA${'IOSFODNN7EXAMPLE'}`, 'IOSFODNN7EXAMPLE'],
  [`aws_secret_access_key = ${rnd(40, 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY')}`, rnd(40, 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY')],
  [`stripe sk_live_${rnd(24)}`, rnd(24)],
  [`stripe rk_test_${rnd(24)}`, rnd(24)],
  [`webhook whsec_${rnd(32)}`, rnd(32)],
  [`slack xoxb-${'1234567890'}-${rnd(24)}`, rnd(24)],
  [`slack user xoxp-${rnd(30)}`, rnd(30)],
  [`post to https://hooks.slack.com/services/T0000/B0000/${rnd(24)}`, rnd(24)],
  [`jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${rnd(43)}`, 'eyJzdWIiOiIxMjM0NTY3ODkwIn0'],
  [`Authorization: Bearer ${rnd(30)}`, rnd(30)],
  [`authorization: Token ${rnd(30)}`, rnd(30)],
  [`Authorization: Weird-Scheme ${rnd(20)}`, rnd(20)],
  [`curl -H "x-api-key: ${rnd(30)}"`, rnd(30)],
  [`{"api_key": "${rnd(24)}"}`, rnd(24)],
  [`"client_secret":"${rnd(24)}"`, rnd(24)],
  [`GET https://api.example.com/v1/data?key=${rnd(20)}&q=1`, rnd(20)],
  [`https://x.blob.core.windows.net/c/f?sv=2020&sig=${rnd(30)}`, rnd(30)],
  [`postgres://admin:${'hunter2pass'}@db.example.com:5432/app`, 'hunter2pass'],
  [`https://bob:pa/ss${'word9'}@host.example.com/`, `pa/ss${'word9'}`],
  [`pilot token pc_${rnd(43, 'abcDEF123_-xyzXYZ789')}`, rnd(43, 'abcDEF123_-xyzXYZ789')],
  [`telegram 123456789:AA${rnd(33)}`, rnd(33)],
  [`-----BEGIN OPENSSH PRIVATE KEY-----\n${rnd(64)}\n${rnd(64, 'xyzXYZ0123')}\n-----END OPENSSH PRIVATE KEY-----`, rnd(64)],
  [`-----BEGIN RSA PRIVATE KEY-----\n${rnd(64)}`, rnd(64)],
  ['password: hunter2', 'hunter2'],
  ['Password=Tr0ub4dor&3', 'Tr0ub4dor&3'],
  ['{"password":"correct-horse-9"}', 'correct-horse-9'],
  ['my password is Sunshine2024!', 'Sunshine2024!'],
  ['wifi password: kalimera123', 'kalimera123'],
  ['PIN: 4821', '4821'],
  ['ο κωδικός μου είναι Kal1mera!', 'Kal1mera!'],
  ['κωδικός πρόσβασης: θάλασσα77', 'θάλασσα77'],
  ['συνθηματικό: Αθηνα2024', 'Αθηνα2024'],
  ['login john@example.com:Hunter2Pass', 'Hunter2Pass'],
  ['email maria@example.gr password M4ria!x', 'M4ria!x'],
  ['card 4111 1111 1111 1111 exp 12/29', '4111 1111 1111 1111'],
  ['card 5555-5555-5555-4444', '5555-5555-5555-4444'],
  ['amex 378282246310005', '378282246310005'],
  ['visa 4012888888881881', '4012888888881881'],
  ['IBAN GR16 0110 1250 0000 0001 2300 695', 'GR16 0110 1250 0000 0001 2300 695'],
  ['IBAN: DE89370400440532013000', 'DE89370400440532013000'],
  ['pay to GB82 WEST 1234 5698 7654 32 today', 'GB82 WEST 1234 5698 7654 32'],
  [`ΑΦΜ: ${afm('09000004')}`, afm('09000004')],
  [`Α.Φ.Μ. ${afm('12345678')}`, afm('12345678')],
  [`AMKA ${amka('0101801234')}`, amka('0101801234')],
  [`ΑΜΚΑ: ${amka('3112951111')}`, amka('3112951111')],
  [`masked key gsk_ab12****************wxyz`, 'ab12****'],
  [`generic token ${rnd(32, 'Zq8Lm2Xv9Rt4Wp7Ks3Nb6Hd1Fj5Gc0')}`, rnd(32, 'Zq8Lm2Xv9Rt4Wp7Ks3Nb6Hd1Fj5Gc0')],
];

const NORMAL = [
  'Open the BBC weather page for Athens tomorrow.',
  'Βρες μου τρία σπίτια στο spitogatos στην Αθήνα έως 600 ευρώ.',
  'Τι καιρό θα κάνει αύριο στα Χανιά;',
  'The password is wrong, try again.',
  'Your password must have at least 8 characters.',
  'Forgot your password?',
  'Ο κωδικός είναι λάθος.',
  'Ξέχασες τον κωδικό σου;',
  'Call me at 6912345678 or 2101234567.',
  'Order number 1234567 ships on 2026-12-18.',
  'The meeting is at 10:30 on 16/12/2026.',
  'Send an email to maria@example.gr about the invoice.',
  'Contact john@example.com: we answer within a day.',
  'Email: info@shop.gr / Tel: 210 1234567',
  'Read https://medium.com/@bob/my-first-post now.',
  'The model is claude-opus-5-5 with effort low.',
  'Commit 9fceb02d0ae598e95dc970b74767f19372d61af8 fixed it.',
  'Request id req_011CTxyz7Q8bZk3pLmN4vR2s failed, cf-ray 8f1a2b3c4d5e6f70-CDG.',
  'UUID 123e4567-e89b-12d3-a456-426614174000 is the session.',
  'Visit https://www.skroutz.gr/s/12345678/iphone-15-pro-max-256gb.html',
  'Το νέο iPhone κοστίζει 1.299 ευρώ στο Skroutz.',
  'Η παράσταση αρχίζει στις 21:00 στο Ηρώδειο.',
  'Ανοιξε το YouTube και βάλε μουσική για διάβασμα.',
  'Γράψε ένα email στον Γιώργο ότι αργώ δέκα λεπτά.',
  'The token bucket refills 60 times per minute.',
  'Set the API key in the settings window.',
  'Authorization failed because the session expired.',
  'The secret to good bread is time.',
  'Product code: ABC-123-XYZ',
  'EAN 5201234567890 is on the box.',
  'Population of Greece: 10,413,982 in 2023.',
  'Price 1 234 567 euros for the villa in Mykonos.',
  'Pass the salt, please.',
  'The pin is on the map near the port.',
  'She passed the exam with 18.5 out of 20.',
  'Tracking number 00340434161094042557 is in transit.',
  'Version 1.66.0 of playwright-core is installed.',
  'Path /home/user/projects/pilot/src/web.js has 531 lines.',
  'The file is /v1beta/models/gemini-2/generateContent.',
  'Το ΑΦΜ της εταιρείας λείπει από το τιμολόγιο.',
  'Στείλε μου τον λογαριασμό της ΔΕΗ μέχρι την Παρασκευή.',
  'Κλείσε τραπέζι για τέσσερις στις 9 το βράδυ.',
  'Πόσο κάνει το ταξί από το αεροδρόμιο ως το Σύνταγμα;',
  'Turn the volume down and play the next song.',
  'Show me flights from Athens to London on 20 December.',
  'The base64 alphabet uses A-Z, a-z, 0-9, + and /.',
  'GitHub Actions ran 240 tests in 18 seconds.',
  'Bearer bonds were common in the 1920s.',
  'The ISBN 978-0-306-40615-7 is on the back cover.',
  'Room 4B, floor 3, building ΑΒΓ-12.',
  'My password manager is 1Password.',
  'The hash sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 matches.',
];

test(`${SECRETS.length} secret samples are masked, and the text around them stays`, () => {
  assert.ok(SECRETS.length >= 50);
  for (const [text, secret] of SECRETS) {
    const out = redact(text);
    assert.ok(out.includes(MARK), `not masked: ${text}`);
    assert.ok(!out.includes(secret), `left visible: ${secret} in ${out}`);
  }
  assert.equal(redact('password: hunter2'), `password: ${MARK}`, 'the label stays');
  assert.equal(redact('Authorization: Bearer abcdefghijkl'), `Authorization: Bearer ${MARK}`);
  assert.equal(redact('https://u:p4ss@db.example.com/x'), `https://${MARK}@db.example.com/x`, 'host stays readable');
});

test(`${NORMAL.length} normal Greek and English sentences stay unchanged`, () => {
  assert.ok(NORMAL.length >= 50);
  for (const s of NORMAL) assert.equal(redact(s), s);
});

test('bad input: non-strings come back as they are; long text is cut; known values are masked', () => {
  for (const v of [undefined, null, 0, 42, true, {}, [], '']) assert.deepEqual(redact(v), v);
  assert.equal(redact('x'.repeat(MAX_SCAN + 10)).length, MAX_SCAN);
  assert.equal(redact('the code is abc-secret-xyz now', ['abc-secret-xyz', 'ab', null, 5]), `the code is ${MARK} now`);
  assert.equal(redact('aaa bbb', ['a']), 'aaa bbb', 'a value shorter than 3 chars is ignored');
});

test('redactDeep masks strings in objects and arrays and keeps other values', () => {
  const v = redactDeep({ request: ['password: hunter2'], ms: 5, ok: true, nil: null, steps: [{ input: '{"text":"sk-ant-abcdefghijklmnop"}' }] });
  assert.deepEqual(v, { request: [`password: ${MARK}`], ms: 5, ok: true, nil: null, steps: [{ input: `{"text":"${MARK}"}` }] });
});

test('speed: a 12,000 char page snapshot redacts in a few ms', () => {
  const page = Array.from({ length: 200 }, (_, i) => `- link "Article ${i} about Athens weather" [ref=e${i}]:\n  - /url: https://example.com/news/${i}`).join('\n').slice(0, 12000);
  redact(page);
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) redact(page);
  const ms = (performance.now() - t0) / 20;
  console.log(`redact 12k snapshot: ${ms.toFixed(2)} ms`);
  assert.ok(ms < 20, `${ms} ms`);
});
