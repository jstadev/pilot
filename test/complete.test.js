// providers.complete: the one-shot call of the dictation polish (src/providers/complete.js), with fake SDKs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { complete, dropCodexSession, CLAUDE_MODEL, MAX_OUTPUT_TOKENS } from '../src/providers/complete.js';
import * as providers from '../src/providers/index.js';

const binaries = { find: (p) => `/opt/fake/${p}` };
const req = { system: 'Fix the grammar.', text: 'i has a apple' };

// A fake Claude SDK query: records its options, answers with one result unless the abort ends it first.
function fakeQuery({ result = 'I have an apple.', subtype = 'success', wait = 0 } = {}) {
  const calls = [];
  const query = ({ prompt, options }) => {
    calls.push({ prompt, options });
    return (async function* () {
      yield { type: 'system', subtype: 'init' };
      if (wait) await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, wait);
        options.abortController.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted: Fix the grammar i has')); });
      });
      yield { type: 'result', subtype, is_error: subtype !== 'success', result };
    })();
  };
  return { query, calls };
}

test('complete: Claude is one cheap call with no tools and no session, and returns the answer text', async () => {
  const { query, calls } = fakeQuery();
  assert.equal(await complete('claude', req, { query, binaries }), 'I have an apple.');
  const { prompt, options } = calls[0];
  assert.equal(prompt, 'i has a apple');
  assert.equal(options.systemPrompt, 'Fix the grammar.');
  assert.equal(options.model, CLAUDE_MODEL);
  assert.deepEqual([options.maxTurns, options.tools, options.mcpServers, options.settingSources, options.persistSession],
    [1, [], {}, [], false]);
  assert.equal(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, String(MAX_OUTPUT_TOKENS));
  assert.equal(options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(options.pathToClaudeCodeExecutable, '/opt/fake/claude');
});

test('complete: the signal ends the call, a failed answer is an error with no private text', async () => {
  const { query } = fakeQuery({ wait: 5000 });
  const ctl = new AbortController();
  const started = Date.now();
  setTimeout(() => ctl.abort(), 30);
  await assert.rejects(complete('claude', { ...req, signal: ctl.signal }, { query, binaries }), /^Error: Stopped\.$/);
  assert.ok(Date.now() - started < 1000);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(complete('claude', { ...req, signal: aborted.signal }, { query, binaries }), /Stopped/);
  const failed = fakeQuery({ subtype: 'error_during_execution', result: 'secret detail' });
  await assert.rejects(complete('claude', req, { query: failed.query, binaries }), (e) => !/secret/.test(e.message));
  // The program is not downloaded yet: a plain error, and no download starts.
  await assert.rejects(complete('claude', req, { query, binaries: { find: () => null } }), /not on this computer/);
});

test('complete: Codex runs one read-only thread with no network and honours the signal', async () => {
  const seen = [];
  class Codex {
    constructor(o) { seen.push(['new', o]); }
    startThread(o) { seen.push(['thread', o]); return { run: async (input, { signal }) => { seen.push(['run', input, signal]); return { finalResponse: 'I have an apple.' }; } }; }
  }
  const ctl = new AbortController();
  assert.equal(await complete('codex', { ...req, signal: ctl.signal }, { Codex, binaries }), 'I have an apple.');
  assert.equal(seen[0][1].codexPathOverride, '/opt/fake/codex');
  assert.equal(seen[0][1].env.OPENAI_API_KEY, undefined);
  assert.deepEqual([seen[1][1].sandboxMode, seen[1][1].networkAccessEnabled, seen[1][1].webSearchMode], ['read-only', false, 'disabled']);
  assert.equal(seen[2][1], 'Fix the grammar.\n\ni has a apple');
  assert.equal(seen[2][2], ctl.signal);
  class Broken { startThread() { return { run: async () => { throw new Error('stderr: private'); } }; } }
  await assert.rejects(complete('codex', req, { Codex: Broken, binaries }), (e) => !/private/.test(e.message));
});

test('complete: bad input is refused before any call', async () => {
  const { query, calls } = fakeQuery();
  for (const [p, r] of [['gemini', req], ['claude', null], ['claude', {}], ['claude', { ...req, text: '' }], ['claude', { ...req, text: 5 }],
    ['claude', { ...req, text: 'x'.repeat(8001) }], ['claude', { ...req, system: '' }], ['claude', { ...req, system: 'x'.repeat(4001) }],
    ['claude', { ...req, signal: {} }]]) {
    await assert.rejects(complete(p, r, { query, binaries }), Error, JSON.stringify([p, r]));
  }
  assert.equal(calls.length, 0);
  assert.equal(providers.complete, complete);
});

// Real files: the Codex exec writes a rollout file per thread; a one-shot call leaves none (the SDK has no ephemeral option).
test('complete: Codex leaves no session file; other sessions and bad ids stay untouched', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-codex-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const now = new Date();
  const day = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const other = path.join(day, 'rollout-2026-12-16T10-00-00-0000aaaa-bbbb-cccc.jsonl');
  fs.writeFileSync(other, '{}\n');
  class Codex {
    startThread() {
      return { id: null, async run() {
        this.id = '019b-thread-1234';
        fs.writeFileSync(path.join(day, `rollout-2026-12-16T23-00-00-${this.id}.jsonl`), '{"private":"text"}\n');
        return { finalResponse: 'Fine.' };
      } };
    }
  }
  const binaries = { find: () => '/opt/fake/codex' };
  assert.equal(await complete('codex', { system: 'Fix it.', text: 'x' }, { Codex, binaries, codexHome: home }), 'Fine.');
  assert.deepEqual(fs.readdirSync(day), [path.basename(other)]);
  // Bad ids never match a file or reach a path.
  for (const id of [undefined, null, '', '../..', 'a/b', '*'.repeat(9), 'x'.repeat(101)]) dropCodexSession(home, id, [now]);
  dropCodexSession(path.join(home, 'missing'), '019b-thread-1234', [now]);
  assert.deepEqual(fs.readdirSync(day), [path.basename(other)]);
});
