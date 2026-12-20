// Review of batch 1: turn waits that never end, and an early request that a later early request overwrote.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/main.js';
import * as settingsStore from '../src/settings.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-review-')); dirs.push(d); return d; };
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
async function setup(turn) {
  const d = await createDaemon({ runtime: path.join(tmp(), 'run'), stateDir: tmp(), settingsFile: path.join(tmp(), 'config.json'), bindsFile: null,
    settings: settingsStore.defaults(), provider: { createAgent: () => new FakeAgent() }, speech: null, platform: null,
    Desk: FakeDesk, Voice: FakeVoice, turn });
  const tag = { mode: 'agent' };
  return { d, agent: d.agent, tag,
    say: (text, o = {}) => d.voice.emit('final', { text, engine: 'local', tag, at: Date.now(), ...o }) };
}

test('a voice state that never changes holds a request only until the longest wait', async () => {
  const { d, agent, say } = await setup({ completeMs: 30, openMs: 100, maxMs: 200 });
  try {
    d.voice.state = 'speech'; // noise: the speech state stays and no state event follows
    say('Open Gmail.');
    await tick(120);
    assert.deepEqual(agent.calls, [], 'it waits while the speaker may still talk');
    await tick(300);
    assert.deepEqual(agent.calls, [['send', 'Open Gmail.']]);
  } finally { await d.close(); }
});

test('the early text of the next part does not take the place of the early text that already went out', async () => {
  const { d, agent, say, tag } = await setup({ completeMs: 40, openMs: 200, joinMs: 5000 });
  try {
    d.voice.emit('early', { text: 'Open the weather.', tag, at: Date.now() });
    await tick(100);
    assert.deepEqual(agent.calls, [['send', 'Open the weather.']]);
    // The next part gives its early text before the final of the first part comes.
    d.voice.emit('early', { text: 'Open the news.', tag, at: Date.now(), from: Date.now() });
    say('Open the weather in Chania.', { early: 'Open the weather.' });
    await tick(150);
    assert.deepEqual(agent.calls, [['send', 'Open the weather.'], ['replace', 'Open the weather in Chania.'],
      ['replace', 'Open the weather in Chania. Open the news.']]);
  } finally { await d.close(); }
});
