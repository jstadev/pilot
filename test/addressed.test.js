import test from 'node:test';
import assert from 'node:assert/strict';
import { addressed, insertAnswer, turnEnd, smallTalk } from '../src/addressed.js';

// Real requests: every one goes to the agent.
const REQUESTS = [
  'Open Gmail.', 'open youtube and play some lo-fi music', 'Close this tab', 'Search for flights to London next Friday',
  'What is the weather in Athens tomorrow?', 'How do I rename this file?', 'Can you send the report to Maria?',
  'Please scroll down a bit', 'Find the cheapest hotel in Crete', 'Show me my calendar for today', 'I need a summary of this page',
  'Type hello world', 'Read the last email', 'Make the window bigger', 'Turn the volume down', 'weather in Thessaloniki',
  'youtube', 'the page is empty', 'That button does nothing', 'Go back', 'Pilot, he said the meeting is at five, add it to my calendar',
  'Thanks, now open Gmail.', 'Translate this paragraph to Greek', 'Is there a train to Patras tonight?', 'Who won the game last night?',
  'yes', 'no, the second one', 'okay', 'Let\'s book the table for eight', 'Reply that I will be late',
  'Άνοιξε το Gmail.', 'Κλείσε την καρτέλα', 'Ψάξε πτήσεις για Λονδίνο', 'Τι καιρό θα κάνει αύριο;', 'Πόσο κάνει ένα εισιτήριο για Πάτρα;',
  'Μπορείς να μου στείλεις το αρχείο;', 'Θέλω να δω τα μηνύματά μου', 'Γράψε ένα email στον Νίκο', 'Πες μου τι λέει η σελίδα',
  'Δείξε μου το ημερολόγιο', 'Παρακαλώ κλείσε το παράθυρο', 'Και τώρα άνοιξε το YouTube', 'Η σελίδα δεν φορτώνει',
  'Βρες μου ένα εστιατόριο κοντά', 'Ναι', 'Τι ώρα είναι;', 'Ποιος κέρδισε χθες;', 'ok so open the downloads folder',
  'Pilot what time is it', 'μετάφρασε αυτό στα αγγλικά', 'Θα ήθελα να κλείσω ραντεβού',
];
// Talk to other people, calls and the TV: none goes to the agent.
const CHATTER = [
  'Hello? Yes, it\'s me.', 'Hi mom', 'How are you?', 'Okay, talk to you later, bye!', 'I\'ll call you back in five minutes.',
  'Love you, see you tonight', 'Haha', 'hmm', 'uh huh', 'He said he would be late again',
  'She was really angry about the whole thing', 'They went to the beach yesterday with the kids',
  'The prime minister announced that taxes will rise next year', 'Olympiacos scored twice in the second half',
  'Γεια σου, τι κάνεις;', 'Τα λέμε αύριο', 'Ναι μωρέ, θα σε πάρω μετά', 'Αντε γεια', 'Χαχα',
  'Ο Γιώργος είπε ότι θα αργήσει', 'Η Μαρία ήταν πολύ κουρασμένη χθες', 'Ο υπουργός δήλωσε ότι οι φόροι θα αυξηθούν',
  'Thank you so much!', 'Φιλάκια, σ\'αγαπώ', 'On my way, be there in ten',
];

test('every real request goes to Pilot', () => {
  assert.ok(REQUESTS.length >= 40);
  const dropped = REQUESTS.filter((t) => !addressed(t).for);
  assert.deepEqual(dropped, []);
});

test('chatter, calls and the TV stay out', () => {
  assert.ok(CHATTER.length >= 20);
  const passed = CHATTER.filter((t) => addressed(t).for);
  assert.deepEqual(passed, []);
  assert.equal(addressed('He said he would be late again').why, 'narration');
  assert.equal(addressed('Hi mom').why, 'chatter');
});

test('bad input passes and never throws', () => {
  for (const v of ['', '   ', '...', null, undefined, 42, {}, 'x'.repeat(10000), '\u0000\u202e']) assert.equal(addressed(v).for, true);
  for (const v of ['', null, undefined, 42, {}]) assert.equal(insertAnswer(v), false);
});

test('the check is fast: under 2 ms per part', () => {
  const all = [...REQUESTS, ...CHATTER];
  const t0 = process.hrtime.bigint();
  for (let r = 0; r < 20; r++) for (const t of all) addressed(t);
  const perPart = Number(process.hrtime.bigint() - t0) / 1e6 / (20 * all.length);
  assert.ok(perPart < 2, `${perPart} ms`);
  const long = 'the page is long '.repeat(500);
  const t1 = process.hrtime.bigint();
  addressed(long);
  assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 20);
});

test('insert the last answer phrases', () => {
  for (const t of ['Insert that.', 'insert the answer', 'Type the answer', 'Pilot, type the last answer please', 'Γράψε την απάντηση.', 'γράψε την απάντηση']) {
    assert.equal(insertAnswer(t), true, t);
  }
  for (const t of ['insert that file into the folder', 'type hello', 'what was the answer', 'γράψε ένα email']) assert.equal(insertAnswer(t), false, t);
});

// The end of a turn: a part that reads as complete goes after a short silence, a part that needs more waits longer.
test('turnEnd: complete requests, open fragments, Greek and English', () => {
  const complete = ['Άνοιξε το Gmail.', 'Open the spreadsheet with the December sales and tell me the total revenue.', 'Τι καιρό θα κάνει αύριο;',
    'Κάνε τη γραμματοσειρά της απάντησής σου.', '50% μεγαλύτερη.', 'Κλείσε όλες τις καρτέλες εκτός από το Gmail', 'Open the downloads folder',
    'ναι', 'stop', 'Go back.', 'Το πρόβλημα είναι ότι δεν ανοίγει.'];
  const open = ['Κάνε το', 'Make it', 'και', 'Κάνε τη γραμματοσειρά της', 'Open the spreadsheet and', 'Βρες μου τα', 'Άνοιξε', 'Gmail',
    'Κάνε το…', 'Open the...', '', '   ', 'η σελίδα', 'μεγαλύτερη'];
  assert.deepEqual(complete.filter((t) => turnEnd(t) !== 'complete'), []);
  assert.deepEqual(open.filter((t) => turnEnd(t) !== 'open'), []);
});

test('smallTalk: thanks and okay only', () => {
  for (const t of ['Thank you.', 'Thanks!', 'Ευχαριστώ.', 'Ευχαριστώ πολύ', 'οκ', 'OK', 'Εντάξει.', 'Okay, great', 'thank you very much']) assert.equal(smallTalk(t), true, t);
  for (const t of ['Thank you, now open Gmail', 'Open the settings', 'όχι', 'Ευχαριστώ, κλείσε το παράθυρο', '', 'you', 'ok open it']) assert.equal(smallTalk(t), false, t);
});

test('smallTalk: bye, yes and noise words are stray words; a stop word or a request is not', () => {
  for (const t of ['Bye.', 'Bye bye', 'Goodbye!', 'Yes', 'yeah', 'Ναι', 'Ναι ναι', 'Hmm', 'um', 'Χαχα', 'Okay.', 'Ok, thanks', 'Αντίο']) assert.equal(smallTalk(t), true, t);
  for (const t of ['Stop', 'Σταμάτα', 'Κλείσ\' το', 'Close it', 'Yes open Gmail', 'Ναι, άνοιξε το Gmail', 'No', 'Bye, then stop the music']) assert.equal(smallTalk(t), false, t);
});
