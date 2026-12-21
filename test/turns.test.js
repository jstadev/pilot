// One utterance is one request: the daemon waits for the end of the turn, joins the parts of a sentence and never starts a
// second request for the second half of a sentence that the agent already works on.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/main.js';
import * as settingsStore from '../src/settings.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-turns-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeAgent extends EventEmitter {
  constructor() { super(); this.calls = []; }
  warm() {}
  send(text) { this.calls.push(['send', text]); }
  replace(text) { this.calls.push(['replace', text]); }
  interrupt() { this.calls.push(['interrupt']); }
  reset() {}
  configure() {}
  close() {}
  get state() { return { agent: 'idle', session: null, model: 'm' }; }
}
class FakeDesk extends EventEmitter {
  start() { return Promise.resolve(); }
  close() {}
  get ownUp() { return true; }
  setPeek() {}
}
class FakeVoice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'ready'; }
  start() { this.listening = true; }
  retag() {}
  setLang() {}
  stop() { this.listening = false; }
}

async function setup({ turn, values } = {}) {
  const home = tmp(), stateDir = tmp();
  const provider = { createAgent: () => new FakeAgent() };
  const d = await createDaemon({ runtime: path.join(tmp(), 'run'), stateDir, settingsFile: path.join(home, 'config.json'), bindsFile: null,
    settings: { ...settingsStore.defaults(), ...values }, provider, speech: null, platform: null, Desk: FakeDesk, Voice: FakeVoice, turn });
  // The part says when the speaker stopped, as Voice does.
  const say = (text, { ago = 0, ...rest } = {}) => d.voice.emit('final', { text, engine: 'local', tag: { mode: 'agent' }, at: Date.now() - ago, ...rest });
  return { d, agent: d.agent, say, stateDir, end: () => d.close() };
}

test('the log example: one sentence with a pause of 600 ms is one request in the agent session', async () => {
  const { agent, say, end } = await setup();
  try {
    say('Κάνε τη γραμματοσειρά της απάντησής σου.');
    await tick(600);
    say('50% μεγαλύτερη.');
    await tick(700);
    // The first half went out after the short silence; the second half stopped it and the whole request went in its place.
    assert.deepEqual(agent.calls, [['send', 'Κάνε τη γραμματοσειρά της απάντησής σου.'],
      ['replace', 'Κάνε τη γραμματοσειρά της απάντησής σου. 50% μεγαλύτερη.']]);
  } finally { await end(); }
});

test('a pause shorter than the end silence: the parts go as one request, with no replace', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 120, openMs: 400 } });
  try {
    say('Κάνε τη γραμματοσειρά της απάντησής σου.');
    await tick(50);
    say('50% μεγαλύτερη.');
    await tick(250);
    assert.deepEqual(agent.calls, [['send', 'Κάνε τη γραμματοσειρά της απάντησής σου. 50% μεγαλύτερη.']]);
  } finally { await end(); }
});

test('a part that needs more waits for it; a complete part goes after the short silence', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 60, openMs: 500, joinMs: 50 } });
  try {
    say('Κάνε το');
    await tick(200);
    assert.deepEqual(agent.calls, [], 'an open part does not go at the short silence');
    say('μεγαλύτερο.');
    await tick(150);
    assert.deepEqual(agent.calls, [['send', 'Κάνε το μεγαλύτερο.']]);
    // An open part alone goes at the long silence.
    say('Κάνε το', { ago: 0 });
    await tick(650);
    assert.deepEqual(agent.calls.at(-1), ['send', 'Κάνε το']);
  } finally { await end(); }
});

test('the end silence counts from the end of the speech, not from the final', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 300, openMs: 900 } });
  try {
    // The part decoded for 280 ms: it goes after 20 ms more, not after 300 ms more.
    say('Open Gmail.', { ago: 280 });
    await tick(120);
    assert.deepEqual(agent.calls, [['send', 'Open Gmail.']]);
  } finally { await end(); }
});

test('a speaker that still talks, or a part that still decodes, holds the request back', async () => {
  const { d, agent, say, end } = await setup({ turn: { completeMs: 40, openMs: 200 } });
  try {
    d.voice.state = 'speech';
    say('Open Gmail.');
    await tick(150);
    assert.deepEqual(agent.calls, []);
    d.voice.state = 'transcribing';
    d.voice.emit('state', 'transcribing');
    await tick(100);
    assert.deepEqual(agent.calls, [], 'a later part is in flight');
    d.voice.state = 'ready';
    d.voice.emit('state', 'ready');
    await tick(100);
    assert.deepEqual(agent.calls, [['send', 'Open Gmail.']]);
  } finally { await end(); }
});

test('thanks and okay while a task runs start no turn and join no request', async () => {
  const { d, agent, say, end } = await setup({ turn: { completeMs: 30, openMs: 100 }, values: { addressCheck: false } });
  try {
    say('Open the settings page.');
    await tick(80);
    say('Thank you.');
    say('Εντάξει.');
    await tick(250);
    assert.deepEqual(agent.calls, [['send', 'Open the settings page.']]);
    // The task ends: the next part is a new request again.
    agent.emit('done', { ok: true, summary: 'Done.', ms: 10, firstMs: 5 });
    say('Close the tab.');
    await tick(100);
    assert.deepEqual(agent.calls.at(-1), ['send', 'Close the tab.']);
    assert.equal(agent.calls.length, 2);
    assert.ok(d.log.some((e) => e.kind === 'you' && e.text === 'Thank you.'), 'the feed still shows what you said');
  } finally { await end(); }
});

test('stray words while a task runs (Bye, Okay, Ναι, noise) never replace or end it; a stop word still stops it', async () => {
  const { agent, say, end, d } = await setup({ turn: { completeMs: 30, openMs: 100 }, values: { addressCheck: false } });
  try {
    say('Open the settings page.');
    await tick(80);
    for (const t of ['Bye.', 'Okay.', 'Ναι', 'Hmm', 'Thank you.']) say(t);
    // An early (provisional) part is dropped the same way and is not marked as sent.
    d.voice.emit('early', { text: 'Okay', tag: { mode: 'agent' }, at: Date.now(), from: Date.now() });
    await tick(250);
    assert.deepEqual(agent.calls, [['send', 'Open the settings page.']]);
    say('Σταμάτα.');
    await tick(60);
    assert.deepEqual(agent.calls.at(-1), ['interrupt']);
  } finally { await end(); }
});

test('narration of the agent goes to the day log only: no feed item, no agent_text, not the answer to insert', async () => {
  const { d, agent, stateDir, end } = await setup({ values: { addressCheck: false } });
  try {
    const events = [];
    d.ipc.broadcast = ((orig) => (ev) => { events.push(ev); return orig(ev); })(d.ipc.broadcast.bind(d.ipc));
    agent.emit('narration', 'Click "Get verified". Key sk-ant-api03-abcdefghijklmnop');
    agent.emit('text', 'Η επαλήθευση ξεκίνησε.');
    agent.emit('done', { ok: true, summary: 'Η επαλήθευση ξεκίνησε.', ms: 10, firstMs: 5 });
    await tick(50);
    assert.deepEqual(events.filter((e) => e.ev === 'agent_text').map((e) => e.text), ['Η επαλήθευση ξεκίνησε.']);
    assert.deepEqual(d.log.filter((e) => e.kind === 'claude').map((e) => e.text), ['Η επαλήθευση ξεκίνησε.']);
    assert.equal(JSON.stringify([events, d.log]).includes('Get verified'), false);
    const file = path.join(stateDir, 'log', new Date().toLocaleDateString('sv') + '.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const narration = lines.filter((l) => l.kind === 'narration');
    assert.equal(narration.length, 1);
    assert.match(narration[0].text, /^Click "Get verified"\. Key \[redacted\]$/);
  } finally { await end(); }
});

test('a part after the agent finished, or after the join time, is a new request', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 30, openMs: 100, joinMs: 150 } });
  try {
    say('Open the settings page.');
    await tick(250);
    say('Make the text larger.');
    await tick(100);
    assert.deepEqual(agent.calls, [['send', 'Open the settings page.'], ['send', 'Make the text larger.']]);
    agent.emit('done', { ok: true, summary: 'Done.', ms: 10, firstMs: 5 });
    say('Close the tab.');
    await tick(100);
    assert.deepEqual(agent.calls.at(-1), ['send', 'Close the tab.']);
  } finally { await end(); }
});

test('the join time counts from the start of the next part, not from its end', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 30, openMs: 100, joinMs: 100 } });
  try {
    say('Open the settings page.');
    await tick(250);
    // A long sentence: its speech began 50 ms after the end of the part before, and it ended 250 ms after it.
    say('Make the text a little larger.', { from: Date.now() - 200 });
    await tick(120);
    assert.deepEqual(agent.calls, [['send', 'Open the settings page.'], ['replace', 'Open the settings page. Make the text a little larger.']]);
  } finally { await end(); }
});

test('Stop drops the request that waits', async () => {
  const { agent, say, end } = await setup({ turn: { completeMs: 60, openMs: 300 } });
  try {
    say('Κάνε το');
    say('Stop.');
    await tick(450);
    assert.deepEqual(agent.calls, [['interrupt']]);
  } finally { await end(); }
});

test('an early request waits for the end silence, and the final replaces its text before it goes', async () => {
  const { d, agent, say, end } = await setup({ turn: { completeMs: 100, openMs: 400 } });
  try {
    const tag = { mode: 'agent' };
    d.voice.emit('early', { text: 'Open the weather.', tag, at: Date.now() });
    await tick(30);
    assert.deepEqual(agent.calls, []);
    say('Open the weather in Chania.', { early: 'Open the weather.' });
    await tick(200);
    assert.deepEqual(agent.calls, [['send', 'Open the weather in Chania.']]);
    // A second early request joins the one that runs. Its final changes the text: the whole request is replaced once more.
    d.voice.emit('early', { text: 'Open the news.', tag, at: Date.now() - 500 });
    await tick(30);
    say('Open the news in Athens.', { early: 'Open the news.', ago: 500 });
    await tick(30);
    assert.deepEqual(agent.calls.slice(1), [['replace', 'Open the weather in Chania. Open the news.'],
      ['replace', 'Open the weather in Chania. Open the news in Athens.']]);
  } finally { await end(); }
});
