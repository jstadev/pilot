// Tests for src/dictation.js (final text -> what Pilot types), the key writer of src/type.js and the dictate path of
// the daemon over the real control socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { dictate, appStyle, polish, createDictation, STYLES } from '../src/dictation.js';
import { pressKeys, typeText } from '../src/type.js';
import { createDaemon } from '../src/main.js';

// Real phrases as a recogniser writes them, with what the user means. Default app (no focus), first part of a session.
const TABLE = [
  // Fillers and stutters
  ['Um, I think we should meet on Thursday, no wait, Friday.', 'I think we should meet on Friday.'],
  ['I I think the the plan is uh good.', 'I think the plan is good.'],
  ['Uh, can you send me the report?', 'Can you send me the report?'],
  ['Hmm, I\'m not sure.', 'I\'m not sure.'],
  ['Ok so the the deploy is done.', 'Ok so the deploy is done.'],
  ['w- what is this', 'what is this'],
  ['W-we should go.', 'We should go.'],
  ['I want I want to go', 'I want to go'],
  ['very very good', 'very very good'],
  ['No, no, that is wrong.', 'No, no, that is wrong.'],
  ['Ααα, ναι, θα το στείλω αύριο.', 'Ναι, θα το στείλω αύριο.'],
  ['Εμ, νομίζω ότι είναι καλό.', 'Νομίζω ότι είναι καλό.'],
  ['Θέλω να, να πάω σπίτι.', 'Θέλω να πάω σπίτι.'],
  ['πολύ πολύ καλό', 'πολύ πολύ καλό'],
  ['Θα έρθω, εεε, στις οκτώ.', 'Θα έρθω, στις οκτώ.'],
  ['(coughs) Hello there.', 'Hello there.'],
  ['[BLANK_AUDIO]', ''],
  // Self-corrections
  ['Εεε, θα έρθω την Πέμπτη, όχι, εννοώ, την Παρασκευή.', 'Θα έρθω την Παρασκευή.'],
  ['Το meeting είναι την Τρίτη, όχι συγγνώμη, την Τετάρτη.', 'Το meeting είναι την Τετάρτη.'],
  ['Στείλε το email στον Γιώργο, δηλαδή όχι, στη Μαρία.', 'Στείλε το email στη Μαρία.'],
  ['send it to Anna, no wait, to Maria', 'send it to Maria'],
  ['I\'ll bring red wine, no wait, white wine', 'I\'ll bring white wine'],
  ['I\'ll bring wine, no wait, beer.', 'I\'ll bring beer.'],
  ['Let\'s meet at five pm, no wait, six pm.', 'Let\'s meet at 6 pm.'],
  ['Call me tomorrow or rather on Monday.', 'Call me on Monday.'],
  // Not sure: the words stay.
  ['No wait, that is fine.', 'No wait, that is fine.'],
  ['Νομίζω, δηλαδή, ότι είναι εντάξει.', 'Νομίζω, δηλαδή, ότι είναι εντάξει.'],
  // Spoken punctuation and layout
  ['Hello comma how are you question mark', 'Hello, how are you?'],
  ['Τι κάνεις ερωτηματικό', 'Τι κάνεις;'],
  ['Γεια σου κόμμα τι κάνεις ερωτηματικό', 'Γεια σου, τι κάνεις;'],
  ['Κλείσε το laptop τελεία', 'Κλείσε το laptop.'],
  ['Er, the build failed exclamation mark', 'The build failed!'],
  ['Dear John comma new paragraph thanks for the update period', 'Dear John,\n\nThanks for the update.'],
  ['Buy milk new line eggs', 'Buy milk\nEggs'],
  ['bullet milk bullet eggs', '- Milk\n- Eggs'],
  ['κουκκίδα γάλα κουκκίδα αυγά', '- Γάλα\n- Αυγά'],
  ['he said open quote hello close quote', 'he said "hello"'],
  ['είπε ανοίγουν εισαγωγικά καλημέρα κλείνουν εισαγωγικά', 'είπε «καλημέρα»'],
  ['νέα παράγραφος', '\n\n'],
  ['New line.', '\n'],
  // The word, not the mark
  ['the comma is wrong', 'the comma is wrong'],
  ['Το κόμμα κέρδισε', 'Το κόμμα κέρδισε'],
  ['The period of time was long.', 'The period of time was long.'],
  // Numbers and dates
  ['twenty five people came at five pm', '25 people came at 5 pm'],
  ['We need ten chairs.', 'We need 10 chairs.'],
  ['I have three cats.', 'I have three cats.'],
  ['one apple', 'one apple'],
  ['two hundred and five', '205'],
  ['about two thousand people', 'about 2000 people'],
  ['I\'ll pay forty five dollars', 'I\'ll pay 45 dollars'],
  ['it costs twenty percent', 'it costs 20%'],
  ['on March fifth', 'on March 5'],
  ['the meeting is on the twenty first of June', 'the meeting is on the 21st of June'],
  ['είκοσι πέντε άτομα στις πέντε Μαρτίου', '25 άτομα στις 5 Μαρτίου'],
  ['Το ραντεβού είναι στις δεκαπέντε Μαρτίου.', 'Το ραντεβού είναι στις 15 Μαρτίου.'],
  ['τριακόσια σαράντα δύο', '342'],
  ['δύο χιλιάδες είκοσι έξι', '2026'],
  ['Τρεις χιλιάδες πεντακόσια', '3500'],
  ['σαράντα τοις εκατό', '40%'],
  // A repeated number word is meant: a phone number, a PIN, a year (v6 review D1).
  ['My number is five five five, one two one two.', 'My number is five five five, one two one two.'],
  ['Το PIN είναι δύο δύο τέσσερα.', 'Το PIN είναι δύο δύο τέσσερα.'],
  ['twenty twenty four', '2024'],
  ['I was born in nineteen eighty four.', 'I was born in 1984.'],
  ['in twenty oh five we met', 'in 2005 we met'],
  ['We need two thousand and five units.', 'We need 2005 units.'],
  ['ten ten', '10:10'],
  ['Μεγάλη τιμή, εκατό ευρώ.', 'Μεγάλη τιμή, 100 ευρώ.'],
  // Mixed Greek and English stays as said
  ['Πήγα στο Starbucks και πήρα ένα latte.', 'Πήγα στο Starbucks και πήρα ένα latte.'],
];

test(`dictate: ${TABLE.length} real phrases in Greek, English and mixed`, () => {
  assert.ok(TABLE.length >= 40);
  for (const [said, want] of TABLE) assert.deepEqual(dictate(said), { text: want }, said);
});

test('dictate: edit commands are whole utterances only', () => {
  for (const said of ['delete that', 'Delete that.', 'scratch that', 'Σβήσε το.', 'σβήσε αυτό', 'διάγραψε το']) assert.deepEqual(dictate(said), { command: 'erase' }, said);
  for (const said of ['Undo.', 'undo that', 'Αναίρεση.']) assert.deepEqual(dictate(said), { command: 'undo' }, said);
  // Inside a sentence they are words.
  assert.deepEqual(dictate('Delete that please'), { text: 'Delete that please' });
  assert.deepEqual(dictate('I want to undo the change.'), { text: 'I want to undo the change.' });
});

test('dictate: spacing and capitals follow what was typed before', () => {
  assert.deepEqual(dictate('world.', { before: 'Hello' }), { text: ' world.' });
  assert.deepEqual(dictate('how are you', { before: 'Hello there.' }), { text: ' How are you' });
  assert.deepEqual(dictate(', and you', { before: 'Hello' }), { text: ', and you' });
  assert.deepEqual(dictate('next', { before: 'line\n' }), { text: 'Next' });
  assert.deepEqual(dictate('κουκκίδα ψωμί', { before: '- Γάλα' }), { text: '\n- Ψωμί' });
});

test('appStyle: terminals and editors literal, mail apps email, chat apps chat, the rest default', () => {
  const cases = [
    [{ app: 'foot', title: '~' }, 'literal'], [{ app: 'kitty' }, 'literal'], [{ app: 'Alacritty' }, 'literal'],
    [{ app: 'org.gnome.Terminal' }, 'literal'], [{ app: 'WindowsTerminal.exe' }, 'literal'], [{ app: 'iTerm2' }, 'literal'],
    [{ app: 'Terminal' }, 'literal'], [{ app: 'Code', title: 'slack.js - Visual Studio Code' }, 'literal'], [{ app: 'Cursor' }, 'literal'],
    [{ app: 'jetbrains-idea' }, 'literal'], [{ app: 'pycharm64.exe' }, 'literal'],
    [{ app: 'thunderbird' }, 'email'], [{ app: 'OUTLOOK.EXE' }, 'email'], [{ app: 'chromium', title: 'Inbox (3) - me@example.com - Gmail' }, 'email'],
    [{ app: 'firefox', title: 'Mail - Anna - Outlook' }, 'email'],
    [{ app: 'Slack' }, 'chat'], [{ app: 'discord' }, 'chat'], [{ app: 'Telegram.exe' }, 'chat'], [{ app: 'chrome', title: '(2) WhatsApp' }, 'chat'],
    [{ app: 'brave', title: 'Messenger' }, 'chat'], [{ app: 'chromium', title: 'general (Channel) - Team - Slack' }, 'chat'],
    [{ app: 'chromium', title: 'How to bake bread - Google Search' }, 'default'], [{ app: 'gedit' }, 'default'], [null, 'default'],
    [{ app: 5, title: {} }, 'default'], [{ app: 'x'.repeat(5000) }, 'default'],
  ];
  for (const [focus, want] of cases) assert.equal(appStyle(focus), want, JSON.stringify(focus)?.slice(0, 80));
});

test('dictate: each app style', () => {
  const slack = { app: 'Slack' }, gmail = { app: 'chromium', title: 'Inbox - Gmail' }, foot = { app: 'foot' };
  // Chat: no final full stop, unless the user said it; a new line is its own key (see the session test).
  assert.deepEqual(dictate('See you tomorrow.', { focus: slack }), { text: 'See you tomorrow' });
  assert.deepEqual(dictate('See you tomorrow period', { focus: slack }), { text: 'See you tomorrow.' });
  assert.deepEqual(dictate('Are you there?', { focus: slack }), { text: 'Are you there?' });
  assert.deepEqual(dictate('line one new line line two', { focus: slack }), { text: 'line one\nLine two' });
  // Email: sentences with a capital and an end mark.
  assert.deepEqual(dictate('thanks for the update', { focus: gmail }), { text: 'Thanks for the update.' });
  assert.deepEqual(dictate('see you soon', { focus: gmail, before: 'Hi Anna,\n' }), { text: 'See you soon.' });
  assert.deepEqual(dictate('and Maria', { focus: gmail, before: 'Hi Anna' }), { text: ' and Maria.' });
  // Terminal and code: literal, no added capital or end mark.
  assert.deepEqual(dictate('Git status.', { focus: foot }), { text: 'git status' });
  assert.deepEqual(dictate('Um, npm test.', { focus: foot }), { text: 'npm test' });
  assert.deepEqual(dictate('Const value equals ten.', { focus: { app: 'Code.exe' } }), { text: 'const value equals 10' });
  assert.deepEqual(dictate('next step', { focus: foot, before: 'done.' }), { text: ' next step' });
  // Verbatim: the words as heard, only the spacing.
  assert.deepEqual(dictate('Um, the the thing period', { style: 'verbatim', before: 'x' }), { text: ' Um, the the thing period' });
});

test('dictate: bad input', () => {
  for (const bad of [null, undefined, 5, {}, ['a']]) assert.throws(() => dictate(bad), /must be a string/);
  for (const style of ['raw', '', 'CLEAN', null]) assert.throws(() => dictate('hi', { style }), /dictation style/);
  assert.deepEqual(dictate(''), { text: '' });
  assert.deepEqual(dictate('   \n\t '), { text: '' });
  assert.deepEqual(dictate('...?!'), { text: '' });
  // Control characters never reach the window; the length is capped.
  assert.deepEqual(dictate('a\u0000b\u001bc\u007f'), { text: 'a b c' });
  assert.ok(dictate('word '.repeat(50000)).text.length <= 8000);
  assert.deepEqual(dictate('hi', { before: 42 }), { text: 'hi' });
});

// A writer that records what reaches the window.
function screen() {
  const s = { text: '', calls: [] };
  s.write = async (t) => { s.calls.push(['type', t]); s.text += t; };
  s.press = async (keys) => {
    s.calls.push(['keys', keys.length, keys[0]]);
    for (const k of keys) {
      if (k === 'BackSpace') s.text = [...new Intl.Segmenter().segment(s.text)].slice(0, -1).map((x) => x.segment).join('');
      else s.text += '\n';
    }
  };
  return s;
}

test('session: delete that, undo, scratch that remove what Pilot typed, by BackSpace count', async () => {
  const d = createDictation(), s = screen();
  const run = (t, o = {}) => d.run(t, { write: s.write, press: s.press, ...o });
  assert.deepEqual(await run('Γεια σου κόμμα'), { typed: 'Γεια σου,', deleted: '' });
  assert.deepEqual(await run('τι κάνεις ερωτηματικό'), { typed: ' τι κάνεις;', deleted: '' });
  assert.equal(s.text, 'Γεια σου, τι κάνεις;');
  assert.deepEqual(await run('σβήσε το'), { typed: '', deleted: ' τι κάνεις;' });
  assert.deepEqual(s.calls.at(-1), ['keys', 11, 'BackSpace']);
  assert.equal(s.text, 'Γεια σου,');
  // Undo after a delete types it again; undo after typing removes it.
  assert.deepEqual(await run('undo'), { typed: ' τι κάνεις;', deleted: '' });
  assert.equal(s.text, 'Γεια σου, τι κάνεις;');
  await run('Αναίρεση.');
  assert.equal(s.text, 'Γεια σου,');
  await run('scratch that');
  await run('delete that');
  assert.equal(s.text, '');
  // Nothing left: nothing pressed.
  const before = s.calls.length;
  assert.deepEqual(await run('delete that'), { typed: '', deleted: '' });
  assert.equal(s.calls.length, before);
  // A new session forgets the old parts.
  await run('one more');
  d.reset();
  assert.deepEqual(await run('delete that'), { typed: '', deleted: '' });
  assert.equal(s.text, 'one more');
});

test('session: a new line is a key; chat apps get Shift+Return; no key writer types a new line', async () => {
  const d = createDictation(), s = screen();
  await d.run('Buy milk new line eggs', { write: s.write, press: s.press, focus: async () => ({ app: 'Slack' }) });
  assert.deepEqual(s.calls, [['type', 'Buy milk'], ['keys', 1, 'shift+Return'], ['type', 'Eggs']]);
  await d.run('delete that', { write: s.write, press: s.press });
  assert.deepEqual(s.calls.at(-1), ['keys', 13, 'BackSpace']);
  const e = createDictation(), t = screen();
  await e.run('a new line b', { write: t.write, press: t.press, focus: async () => ({ app: 'gedit' }) });
  assert.deepEqual(t.calls[1], ['keys', 1, 'Return']);
  const f = createDictation(), u = screen();
  await f.run('a new line b', { write: u.write });
  assert.equal(u.text, 'a\nB');
});

test('session: failures leave the history as the window is', async () => {
  const d = createDictation(), s = screen();
  await d.run('hello', { write: s.write, press: s.press });
  // No key writer: the delete fails and "hello" stays deletable.
  await assert.rejects(d.run('delete that', { write: s.write }), /cannot press keys/);
  await assert.rejects(d.run('delete that', { write: s.write, press: async () => { throw new Error('focus moved'); } }), /focus moved/);
  assert.equal(d.before, 'hello');
  // A write that fails half way: what reached the window is what a delete removes.
  let n = 0;
  const flaky = async (t) => { if (++n === 2) throw new Error('window closed'); s.text += t; };
  await assert.rejects(d.run('a new line b', { write: flaky, press: s.press }), /window closed/);
  assert.equal(d.before, 'hello a\n');
  // A focus lookup that fails or hangs gives the default style, in time.
  const t0 = Date.now();
  assert.deepEqual(await d.run('x.', { write: s.write, focus: () => new Promise(() => {}) }), { typed: 'X.', deleted: '' });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(await d.run('y', { write: s.write, focus: () => { throw new Error('no'); } }), { typed: ' Y', deleted: '' });
  await assert.rejects(d.run('z', {}), /write must be a function/);
});

test('polish: the agent rewrite within the budget, else the clean text', async () => {
  const s = screen(), d = createDictation();
  const seen = [];
  const good = async (req) => { seen.push(req); return 'I think we should go.'; };
  assert.deepEqual(await d.run('I think we should goes', { style: 'polish', write: s.write, complete: good }), { typed: 'I think we should go.', deleted: '' });
  assert.equal(seen[0].text, 'I think we should goes');
  assert.match(seen[0].system, /grammar/);
  assert.ok(seen[0].signal instanceof AbortSignal);
  // Late: the clean text after the budget, and the request is aborted.
  let signal;
  const slow = (req) => { signal = req.signal; return new Promise(() => {}); };
  const t0 = Date.now();
  assert.deepEqual(await createDictation().run('Um, hello there', { style: 'polish', write: s.write, complete: slow, polishMs: 80 }), { typed: 'Hello there', deleted: '' });
  assert.ok(Date.now() - t0 < 500 && signal.aborted);
  assert.equal(await polish('hello', { complete: slow, ms: 50 }), null);
  // A failure, an answer that adds content, another script or a non-string: the clean text.
  assert.equal(await polish('hello there', { complete: async () => { throw new Error('offline'); } }), null);
  assert.equal(await polish('hello there', { complete: async () => 'Hello there! Here is a long poem about the sea and the sky and more.' }), null);
  assert.equal(await polish('γεια σου', { complete: async () => 'hello you' }), null);
  assert.equal(await polish('hello there', { complete: async () => ({ text: 'x' }) }), null);
  assert.equal(await polish('hello there', { complete: async () => '"Hello there."' }), 'Hello there.');
  assert.equal(await polish('hello', {}), null);
  assert.equal(await polish('', { complete: good }), null);
  // Terminals are never polished; edit commands never go to the agent.
  let called = 0;
  const count = async () => { called++; return 'X'; };
  const e = createDictation();
  await e.run('git status', { style: 'polish', write: s.write, press: s.press, complete: count, focus: async () => ({ app: 'kitty' }) });
  await e.run('delete that', { style: 'polish', write: s.write, press: s.press, complete: count });
  assert.equal(called, 0);
  assert.deepEqual(STYLES, ['verbatim', 'clean', 'polish']);
});

test('speed: the local pipeline p95 is under 5 ms per part', () => {
  const times = [];
  for (let r = 0; r < 30; r++) {
    for (const [said] of TABLE) {
      const t = process.hrtime.bigint();
      dictate(said, { before: 'Some earlier text.', focus: { app: 'chromium', title: 'Inbox - Gmail' } });
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)], p50 = times[Math.floor(times.length / 2)];
  console.log(`dictation local pipeline: ${times.length} parts, p50 ${p50.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms, max ${times.at(-1).toFixed(3)} ms`);
  assert.ok(p95 < 5, `p95 ${p95} ms`);
});

test('pressKeys: one writer run with checked keys; bad keys refused', async () => {
  const got = [];
  await pressKeys(['BackSpace', 'BackSpace', 'shift+Return'], { press: async (a) => { got.push(a); } });
  assert.deepEqual(got, [['-k', 'BackSpace', '-k', 'BackSpace', '-M', 'shift', '-k', 'Return', '-m', 'shift', '-k', 'VoidSymbol']]);
  for (const bad of [[], 'BackSpace', null, ['rm -rf /'], ['ctrl+'], ['hyper+x'], [5], Array(8001).fill('BackSpace')]) {
    await assert.rejects(pressKeys(bad, { press: async () => {} }), Error, JSON.stringify(bad)?.slice(0, 40));
  }
  await assert.rejects(pressKeys(['BackSpace'], { press: async () => { throw Object.assign(new Error('x'), { stderr: 'no seat\nmore' }); } }),
    { message: 'Pressing keys in your window failed: no seat' });
});

test('typeText: without space the text goes as given (dictation sets the spacing)', async () => {
  const got = [];
  assert.equal(await typeText(' world.', { write: async (t) => { got.push(t); } }), ' world.');
  assert.deepEqual(got, [' world.']);
});

// ---- The daemon: a final part in dictate mode over the real control socket ----
class FakeVoice extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.listening = false; this.state = 'off'; }
  start(tag) { this.tag = tag; this.listening = true; this.state = 'ready'; this.emit('state', 'ready'); }
  retag(tag) { this.tag = tag; }
  setLang() {}
  stop() { if (!this.listening) return; this.listening = false; this.state = 'off'; this.emit('state', 'off'); }
}
class FakeAgent extends EventEmitter {
  get state() { return { agent: 'idle', session: null, model: 'claude-opus-5-5' }; }
  send() {} configure() {} warm() {} interrupt() {} reset() {} close() {}
}
function client(file) {
  const sock = net.createConnection(file), events = [], waiters = [];
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const ev = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); events.push(ev);
      for (const w of [...waiters]) if (w.f(ev)) { waiters.splice(waiters.indexOf(w), 1); w.r(ev); }
    }
  });
  return {
    sock, events, ready: new Promise((r) => sock.on('connect', r)),
    send: (o) => sock.write(JSON.stringify(o) + '\n'),
    until: (f) => { const hit = events.find(f); return hit ? Promise.resolve(hit) : new Promise((r) => waiters.push({ f, r })); },
  };
}

test('daemon: dictate parts go through dictation; delete that presses BackSpace; dictationStyle is a checked setting', async () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-dict-'));
  const runtime = path.join(tmp(), 'run'), home = tmp(), screenText = [], keys = [];
  class Desk extends EventEmitter {
    get ownUp() { return true; } start() {} close() {} setPeek() {}
    async typeText(t) { screenText.push(t); return t; }
    async pressKeys(k) { keys.push(k); }
    async focusedApp() { return { app: 'Slack', title: 'general' }; }
  }
  const complete = async () => { throw new Error('not called in clean style'); };
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: null,
    provider: { createAgent: () => new FakeAgent(), loginStatus: async () => ({}), login: async () => {}, complete },
    speech: null, platform: null, Desk, Voice: FakeVoice });
  const c = client(path.join(runtime, 'ctl.sock'));
  try {
    await c.ready;
    c.send({ cmd: 'subscribe' });
    const first = await c.until((e) => e.ev === 'settings');
    assert.equal(first.values.dictationStyle, 'clean');
    assert.deepEqual(first.options.dictationStyle.map((o) => o.value), ['clean', 'verbatim', 'polish']);
    c.send({ cmd: 'listen', on: true, mode: 'dictate' });
    await c.until((e) => e.ev === 'state' && e.listening);
    d.voice.emit('final', { text: 'Um, see you on Thursday, no wait, Friday.', engine: 'local', tag: d.voice.tag });
    assert.equal((await c.until((e) => e.ev === 'typed')).text, 'See you on Friday');
    d.voice.emit('final', { text: 'Delete that.', engine: 'local', tag: d.voice.tag });
    await c.until((e) => e.ev === 'log' && e.kind === 'typed' && e.text.startsWith('Deleted'));
    assert.deepEqual(screenText, ['See you on Friday']);
    assert.deepEqual(keys, [Array(17).fill('BackSpace')]);
    // The setting: a bad value is refused, a good one applies to the next part.
    c.send({ cmd: 'set', key: 'dictationStyle', value: 'raw' });
    assert.match((await c.until((e) => e.ev === 'error' && e.source === 'settings')).message, /dictationStyle must be one of: clean, verbatim, polish/);
    c.send({ cmd: 'set', key: 'dictationStyle', value: 5 });
    await c.until((e) => e.ev === 'error' && e.source === 'ipc' && /dictationStyle must be a string/.test(e.message));
    c.send({ cmd: 'set', key: 'dictationStyle', value: 'verbatim' });
    await c.until((e) => e.ev === 'settings' && e.values.dictationStyle === 'verbatim');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).dictationStyle, 'verbatim');
    d.voice.emit('final', { text: 'Um, hello.', engine: 'local', tag: d.voice.tag });
    assert.equal((await c.until((e) => e.ev === 'typed' && e.text.includes('hello'))).text, 'Um, hello.');
  } finally { c.sock.destroy(); await d.close(); }
});

// Spoken clock times (live QA bug 3: "ten thirty" became "10 30"), in the clean and the polish style; verbatim keeps them.
const CLOCK = [
  ['Let us meet at ten thirty', 'Let us meet at 10:30', 'en'],
  ['The train leaves at three thirty pm.', 'The train leaves at 3:30 pm.', 'en'],
  ['at nine forty five a.m.', 'at 9:45 a.m.', 'en'],
  ['call me at three oh five', 'call me at 3:05', 'en'],
  ['lunch at twelve fifteen.', 'lunch at 12:15.', 'en'],
  ['ten thirty-five works', '10:35 works', 'en'],
  ['Θα έρθω στις δέκα και μισή', 'Θα έρθω στις 10:30', 'el'],
  ['στις πέντε και τέταρτο', 'στις 5:15', 'el'],
  ['στις δέκα παρά τέταρτο', 'στις 9:45', 'el'],
  ['στις μία παρά τέταρτο', 'στις 12:45', 'el'],
  ['στις δέκα τριάντα', 'στις 10:30', 'el'],
  // Not a time: a unit after it, a comma between, a year, a plain count.
  ['two twenty euros', 'two 20 euros', 'en'],
  ['ten, thirty people came', '10, 30 people came', 'en'],
  ['I bought three apples', 'I bought three apples', 'en'],
  ['the year two thousand', 'the year 2000', 'en'],
];
test(`dictate: ${CLOCK.length} spoken clock times`, () => {
  for (const style of ['clean', 'polish']) {
    for (const [said, want, lang] of CLOCK) assert.equal(dictate(said, { style, lang }).text, want, `${style}: ${said}`);
  }
  assert.equal(dictate('meet at ten thirty', { style: 'verbatim', lang: 'en' }).text, 'meet at ten thirty');
});
