// Speech for Pilot: in agent mode, a spoken part that is clearly meant for someone else (a person in the room, a call,
// the TV) does not go to the agent. A local word check, Greek and English, well under 2 ms. It stops a part only when
// it has a chatter shape and no request shape: a real request always passes, and an unclear part passes too.
// The idea follows freefall (MIT): a check before the planner that the speech is for the agent. Freefall asks a fast
// model; Pilot decides by words, so nothing leaves the computer and nothing waits.
// Also the "insert the last answer" phrases (the insert-answer action of freefall).

// Lower case, Greek accents off, words only. The question mark stays as its own token.
const plain = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().normalize('NFC')
  .replace(/[;;]/g, ' ? ').replace(/[?]/g, ' ? ').replace(/[’']/g, '\'').replace(/[^\p{L}\p{N}?' ]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
const set = (s) => new Set(s.split(' '));

// Words that may open a request before its verb: "please open", "και τώρα κλείσε".
const LEAD = set('please ok okay so and now then hey also just pilot παρακαλω λοιπον και τωρα ρε ελα αντε επισης μετα πιλοτε');
const NAME = set('pilot pilots πιλοτ πιλοτε παιλοτ');
// Imperatives that open a request.
const VERBS = set('open close go show find search look play pause stop type write send click scroll make create check tell read '
  + 'start run set turn take put move add delete remove copy paste save book order switch use download upload print '
  + 'mute unmute zoom reply forward answer call text email message translate summarize summarise explain list count compare '
  + 'fix change rename install update refresh reload select press hit drag fill sign log buy cancel undo redo minimize maximize '
  + 'navigate visit google browse watch listen record share post publish schedule remind note plan draft compose attach '
  + 'ανοιξε κλεισε πηγαινε δειξε βρες ψαξε παιξε σταματα γραψε στειλε πατα κανε πες διαβασε ξεκινα τρεξε βαλε γυρνα παρε '
  + 'μετακινησε προσθεσε σβησε διεγραψε αντεγραψε επικολλησε αποθηκευσε κλεισε αλλαξε μεταφρασε εξηγησε μετρα συγκρινε φτιαξε '
  + 'κατεβασε ανεβασε τυπωσε απαντησε καλεσε δες ακου κοιτα συνδεσου ψαξτε ανοιξτε δειξτε θυμισε σημειωσε ετοιμασε επελεξε '
  + 'ανανεωσε εγκαταστησε ενημερωσε κατεγραψε μοιρασου προωθησε σιγασε δυναμωσε χαμηλωσε ανεβα κατεβα');
// Phrases of a request anywhere in the part.
const ASKS = ['can you', 'could you', 'would you', 'will you', 'i want', 'i need', 'i d like', 'i would like', 'id like', 'let s',
  'lets', 'let me', 'show me', 'tell me', 'give me', 'help me', 'find me', 'get me', 'how do i', 'how can i', 'i m looking for',
  'μπορεις', 'μπορειτε', 'θελω', 'θα ηθελα', 'θες να', 'δωσε μου', 'πες μου', 'δειξε μου', 'βοηθησε', 'χρειαζομαι', 'ψαχνω'];
// The first word of a question.
const QUESTION = set('what whats how hows where wheres when who whos why which is are do does did can could should will would '
  + 'τι πως που ποτε ποιος ποια ποιο ποιοι γιατι ποσο ποσα ποση ποσες εχει υπαρχει ειναι');
// Things on the screen: a part about them is for Pilot ("the page is empty", "that button does nothing").
const SCREEN = set('page button screen window file files tab tabs site website link email emails mail inbox message messages '
  + 'document doc folder app browser chrome terminal desktop cursor mouse keyboard volume sound wifi bluetooth calendar '
  + 'spreadsheet sheet video youtube music song playlist settings menu icon text field form password download pdf '
  + 'οθονη σελιδα κουμπι αρχειο αρχεια παραθυρο καρτελα μηνυμα μηνυματα φακελος εφαρμογη τερματικο ηχος ενταση βιντεο '
  + 'τραγουδι μουσικη ρυθμισεις μενου πεδιο κωδικος ημερολογιο');
// First and second person: the user speaks of themselves or to Pilot.
const PERSON = set('i i m im i ll i ve me my mine myself you your yours you re we our us '
  + 'μου σου μας σας εγω εσυ εμεις εσεις εμενα εσενα μπορω θελω εχω κανω ξερω');
// Sounds and words that carry no request on their own (yes, no and okay are not here: they may answer the agent).
const FILLER = set('haha hahaha hehe lol hmm hm mm mmm mhm uh um uhm er erm ah oh ooh wow aha huh '
  + 'χαχα χαχαχα αχα μμ μμμ εε εεε ωχ ωπ αα');
// Calls, greetings, goodbyes and small talk to another person.
const CHAT = ['hello ?', 'hi mom', 'hi dad', 'hey mom', 'hey dad', 'how are you', 'how s it going', 'hows it going', 'what s up',
  'whats up', 'talk to you later', 'talk soon', 'see you', 'see ya', 'bye', 'goodbye', 'good night', 'love you', 'miss you',
  'call you back', 'call you later', 'on my way', 'be there in', 'thank you', 'thanks', 'you re welcome', 'no problem',
  'γεια σου', 'γεια σας', 'γεια', 'τι κανεις', 'τι κανετε', 'πως εισαι', 'τι νεα', 'τα λεμε', 'αντε γεια', 'φιλακια', 'φιλια',
  'σε παιρνω', 'θα σε παρω', 'καληνυχτα', 'ευχαριστω', 'να σαι καλα', 'ερχομαι', 'φτανω', 'σ αγαπω', 'σε αγαπω', 'ελα ναι', 'λεγε', 'οριστε ?'];
// Verbs of a story or a report about others: "he said", "she was", "ήταν", "είπε".
const NARRATION = set('said says told tells was were is are went goes did does has had have wants wanted thinks thought knows knew '
  + 'likes liked got gets came comes will would been being won lost scored announced reported '
  + 'ειπε λεει ηταν ειναι πηγε εκανε θελει ηθελε ξερει εχει ειχε ηρθε κερδισε εχασε ανακοινωσε δηλωσε θα');

const has = (line, phrase) => line.includes(` ${phrase} `);

// The spoken part -> { for: true } or { for: false, why: 'chatter'|'narration' }.
export function addressed(text) {
  const words = plain(text);
  if (!words.length) return { for: true };
  const line = ` ${words.join(' ')} `;
  if (words.some((w) => NAME.has(w))) return { for: true };
  // An imperative that opens any clause: "thanks, now open Gmail" is a request.
  const opener = (ws) => { let i = 0; while (i < ws.length - 1 && LEAD.has(ws[i])) i++; return ws[i]; };
  const first = opener(words);
  if (String(text).split(/[.,!;·\n]|\s(?:and|then|και|μετά|μετα)\s/iu).some((c) => VERBS.has(opener(plain(c)))) || ASKS.some((p) => has(line, p))) return { for: true };
  if (CHAT.some((p) => has(line, p)) || words.every((w) => FILLER.has(w) || w === '?')) return { for: false, why: 'chatter' };
  if (words.includes('?') || QUESTION.has(first) || words.some((w) => SCREEN.has(w) || PERSON.has(w))) return { for: true };
  // Greek verbs in the first person end in -ω (κάνω, πάρω) and in the second in -εις (θέλεις).
  if (words.some((w) => /\p{Script=Greek}{2,}(?:ω|εις)$/u.test(w))) return { for: true };
  if (words.length >= 4 && words.some((w) => NARRATION.has(w))) return { for: false, why: 'narration' };
  return { for: true };
}

// ---- The end of a turn: one utterance is one request ----
// A word that cannot end a request: an article, a preposition or a conjunction ("και", "to", "of").
const HANG = set('the a an and or but to of in on at for with from by that this my your as if so then '
  + 'και να το τη την της του τον των τα τους τις ο η οι ενα μια ενας με σε στο στη στην στον στα στις στους απο για οτι που '
  + 'αλλα θα δεν μη μην πιο ως αν οταν');
// The object of a verb as a pronoun: "κάνε το", "make it". A part of two words that ends in it needs more speech.
const OBJECT = set('it that this them το τα τον την τη αυτο αυτα αυτον αυτην');
// One word that is a whole request or answer.
const SINGLE = set('yes no ok okay stop continue again undo redo cancel next back ναι οχι οκ συνεχισε ξανα ακυρωσε επομενο πισω ενταξει');
const SOFT_END = /(?:\.{3}|…)\s*$/u;
const HARD_END = /[.?!;\u037e]\s*$/u;

// Silence that ends a request (ms after the speaker stopped): after a complete part, after a part that needs more; how long a
// part that comes while the agent runs still joins the request of the part before it; the longest wait for a speaker that
// does not stop.
export const TURN = { completeMs: 450, openMs: 1400, joinMs: 6000, maxMs: 8000 };

// Whether a spoken part reads as the end of a request: 'complete' (a verb and an object, a question, or a sentence that the
// recognizer ended with a mark) or 'open' (a word that needs more, an article, a lone word that is no command).
// Greek and English; a local word check.
export function turnEnd(text) {
  const raw = String(text).trim(), words = plain(raw).filter((w) => w !== '?');
  if (!words.length || SOFT_END.test(raw)) return 'open';
  const last = words.at(-1);
  if (words.length === 1) return SINGLE.has(last) ? 'complete' : 'open';
  if (HANG.has(last) || (words.length <= 2 && OBJECT.has(last))) return 'open';
  if (HARD_END.test(raw)) return 'complete';
  let i = 0;
  while (i < words.length - 1 && LEAD.has(words[i])) i++;
  return words.length >= (VERBS.has(words[i]) || QUESTION.has(words[i]) ? 3 : 4) ? 'complete' : 'open';
}

// Stray words, with no request in them: thanks, okay, bye, yes, noise ("Thank you." is also what a speech engine hears in
// silence). While work runs they start no turn, join no request and end no task; stop words still stop it.
const THANKS = set('thank thanks thx ευχαριστω ευχαριστουμε ok okay οκ οκει ενταξει alright great perfect nice cool fine good ωραια τελεια μπραβο καλα '
  + 'bye goodbye γεια αντιο yes yeah yep yup sure right ναι μαλιστα σωστα');
const THANKS_MORE = set('you very much so a lot bye bye παρα πολυ σε σας και ολα να σαι καλα τα λεμε');
export function smallTalk(text) {
  const words = plain(text).filter((w) => w !== '?');
  if (!words.length || words.length > 5) return false;
  if (words.every((w) => FILLER.has(w))) return true;
  return words.some((w) => THANKS.has(w)) && words.every((w) => THANKS.has(w) || THANKS_MORE.has(w) || FILLER.has(w));
}

// "insert that", "type the answer", "γράψε την απάντηση": the whole part asks to type the last agent answer.
const INSERT = new Set(['insert that', 'insert it', 'insert the answer', 'insert the last answer', 'insert your answer', 'type the answer',
  'type the last answer', 'type your answer', 'type that answer', 'write the answer', 'paste the answer',
  'γραψε την απαντηση', 'γραψε την τελευταια απαντηση', 'γραψε την απαντηση σου', 'βαλε την απαντηση', 'πληκτρολογησε την απαντηση']);
export function insertAnswer(text) {
  const words = plain(text).filter((w) => w !== '?');
  while (words.length > 1 && (LEAD.has(words[0]) || NAME.has(words[0]))) words.shift();
  if (words.at(-1) === 'please' || words.at(-1) === 'παρακαλω') words.pop();
  return INSERT.has(words.join(' '));
}
