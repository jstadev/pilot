// The log sentences of a live session through the whole daemon: push audio -> Voice (a fake speech engine says each part) ->
// turn merge -> the compat agent loop -> a local fake model server -> the real pilot_settings tool -> socket events.
// No paid API is called. Checks: one request per sentence, one request for a sentence that came in two parts, the settings
// change by the agent, and that the only events a popup shows are the answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/main.js';
import * as settingsStore from '../src/settings.js';
import * as providersMod from '../src/providers/index.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const sse = (res, chunks) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
};
const text = (s) => [{ choices: [{ index: 0, delta: { content: s } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
const tool = (name, args) => [
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }];
const said = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((p) => p.text ?? '').join(' '));

test('the session log through the daemon: one request per sentence, result-only popups, settings change by the agent', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-review-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // The model: a slow answer for the font sentence, the settings tool for the pop-up sentence, else "Result n".
  const asked = [];
  const model = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const body = JSON.parse(data), last = body.messages.at(-1), user = body.messages.filter((m) => m.role === 'user').map(said).at(-1) ?? '';
      if (last.role === 'tool') return sse(res, text('Το παράθυρο απάντησης είναι τώρα μεγαλύτερο.'));
      asked.push(user);
      if (user.includes('απάντησης μεγαλύτερο')) return sse(res, tool('pilot_settings', { action: 'set', key: 'popupScale', value: '2' }));
      const reply = () => sse(res, text(`Αποτέλεσμα ${asked.length}.`));
      if (user.includes('γραμματοσειρά')) { const timer = setTimeout(reply, 800); res.on('close', () => clearTimeout(timer)); } else reply();
    });
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  t.after(() => { model.closeAllConnections(); model.close(); });

  // The speech engine says the next scripted text for each part that the chunker closes.
  const script = [];
  const speech = { createSpeech: async () => ({
    stt: {
      createVad: async () => (frame) => frame[0] !== 0,
      create() {
        const rec = new EventEmitter();
        rec.push = () => {};
        rec.end = () => setTimeout(() => rec.emit('final', { text: script.shift() }), 10);
        return rec;
      },
    },
    tts: { voices: () => [] },
  }), play: async () => {} };

  const runtime = path.join(root, 'run'), settingsFile = path.join(root, 'config.json');
  class Desk extends EventEmitter {
    constructor() { super(); this.os = 'linux'; }
    get ownUp() { return false; } start() {} close() {} setPeek() {} hideCursor() {}
  }
  const d = await createDaemon({ runtime, stateDir: path.join(root, 'state'), settingsFile, bindsFile: null, audio: null, speech, platform: null,
    provider: providersMod, Desk, turn: { completeMs: 150, openMs: 400 },
    settings: { ...settingsStore.defaults(), provider: 'custom', model: 'm', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      voiceReply: false, instantCommands: false } });
  t.after(() => d.close());
  const sock = net.connect(path.join(runtime, 'ctl.sock'));
  await new Promise((r) => sock.on('connect', r));
  t.after(() => sock.destroy());
  const events = [];
  let buf = '';
  sock.setEncoding('utf8').on('data', (c) => { buf += c; for (let at; (at = buf.indexOf('\n')) >= 0;) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const until = async (pred, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await tick(20)) if (pred()) return;
    throw new Error('timeout; events: ' + JSON.stringify(events.slice(-8)));
  };
  const dones = () => events.filter((e) => e.ev === 'done');
  sock.write(JSON.stringify({ cmd: 'subscribe' }) + '\n');
  await until(() => events.some((e) => e.ev === 'settings'));
  sock.write(JSON.stringify({ cmd: 'listen', on: true, mode: 'agent' }) + '\n');
  await until(() => d.voice.listening);

  // One spoken part: 600 ms of tone, then 500 ms of silence, which closes the part (agent mode pause 400 ms).
  const tone = new Int16Array(320).fill(4096), quiet = new Int16Array(320);
  const speak = (sentence) => {
    script.push(sentence);
    for (let i = 0; i < 30; i++) d.feed(tone);
    for (let i = 0; i < 25; i++) d.feed(quiet);
  };

  // 1. Two sentences of the log, each after the answer of the one before: one request each, one answer popup each.
  speak('Φτιάξε το retargeting gadget.');
  await until(() => dones().length === 1);
  speak('Μην ανοίγεις σελίδες σε νέο μπράουζερ.');
  await until(() => dones().length === 2);
  assert.deepEqual(asked, ['Φτιάξε το retargeting gadget.', 'Μην ανοίγεις σελίδες σε νέο μπράουζερ.']);

  // 2. One sentence in two parts while the agent works: the first request is replaced by the whole sentence. One answer.
  speak('Κάνε τη γραμματοσειρά της απάντησής σου.');
  await tick(400);
  speak('50% μεγαλύτερη.');
  await until(() => dones().length === 3);
  await tick(1200);
  assert.equal(dones().length, 3, 'the replaced first half gives no answer of its own');
  assert.equal(asked.length, 4);
  assert.equal(asked[3], 'Κάνε τη γραμματοσειρά της απάντησής σου. 50% μεγαλύτερη.');

  // 3. The agent changes a setting of Pilot when the user asks, through the real tool and the check of `pilot set`.
  speak('Κάνε το παράθυρο απάντησης μεγαλύτερο.');
  await until(() => dones().length === 4);
  assert.equal(d.settings.popupScale, 2);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).popupScale, 2, 'saved to the settings file');
  assert.equal(events.filter((e) => e.ev === 'settings').at(-1).values.popupScale, 2, 'the settings event follows');
  assert.equal(asked.length, 5);

  // 4. What a popup shows: the answers only, one per request, in the words of the agent. No error came, nothing was blocked.
  const answers = dones().filter((e) => e.ok && e.summary).map((e) => e.summary);
  assert.deepEqual(answers, ['Αποτέλεσμα 1.', 'Αποτέλεσμα 2.', 'Αποτέλεσμα 4.', 'Το παράθυρο απάντησης είναι τώρα μεγαλύτερο.']);
  assert.deepEqual(events.filter((e) => e.ev === 'error'), []);
  assert.deepEqual(events.filter((e) => e.ev === 'action' && /Blocked/.test(e.label)), []);
});
