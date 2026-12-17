// One-shot answers for small jobs (the dictation polish): one system text, one user text, one string back. No tools, no
// session, no memory. The signal ends the call. The provider's own sign-in pays, like the agent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentBinaries } from '../agent-binary.js';
import { COMPAT_MODEL, STOPPED } from './common.js';
import { agentEnv, checkProvider, claudeEnv, claudeKey, subscriptionsEnabled } from './auth.js';
import { isCompat } from './catalog.js';

// The smallest Claude model and a short answer keep each call cheap and fast.
export const CLAUDE_MODEL = 'claude-haiku-5-5';
export const MAX_OUTPUT_TOKENS = 400;
const SYSTEM_MAX = 4000, TEXT_MAX = 8000;

function check({ system, text, signal }) {
  if (typeof system !== 'string' || !system.trim() || system.length > SYSTEM_MAX) throw new Error(`The system text must be 1 to ${SYSTEM_MAX} characters.`);
  if (typeof text !== 'string' || !text.trim() || text.length > TEXT_MAX) throw new Error(`The text must be 1 to ${TEXT_MAX} characters.`);
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new Error('signal must be an AbortSignal.');
}

// A compat provider answers with the model the user set (request.model) at the address of the settings (request.baseUrl).
async function compat(provider, { system, text, signal, model, baseUrl }, { getKey }) {
  if (typeof model !== 'string' || !COMPAT_MODEL.test(model)) throw new Error('Choose a model for this provider in the settings.');
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.length > 300)) throw new Error('The server address is not valid.');
  const { ApiError, chatOnce } = await import('./compat.js');
  const key = getKey ? await getKey(provider) : undefined;
  try {
    return await chatOnce(provider, { model, baseUrl, system, text, signal, maxTokens: MAX_OUTPUT_TOKENS, key });
  } catch (e) {
    if (signal?.aborted) throw new Error('Stopped.');
    // Pilot's own sentences (sign-in, address, busy) pass; any other error can hold private text.
    throw new Error(e instanceof ApiError ? e.message : STOPPED);
  }
}

// The native CLI only when it is on this computer: a one-shot call never starts a download.
function binary(provider, binaries) {
  const file = binaries.find(provider);
  if (!file) throw new Error('The agent program is not on this computer yet.');
  return file;
}

async function claude({ system, text, signal }, { query, binaries }) {
  const env = claudeEnv(process.env);
  const key = claudeKey(env);
  if (key) env.ANTHROPIC_API_KEY = key;
  else if (!subscriptionsEnabled()) throw new Error('Sign in with a Claude API key.');
  env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(MAX_OUTPUT_TOKENS);
  const file = binary('claude', binaries);
  const run = query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const q = run({ prompt: text, options: {
      model: CLAUDE_MODEL, systemPrompt: system, maxTurns: 1, tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [],
      persistSession: false, thinking: { type: 'disabled' }, env, abortController,
      pathToClaudeCodeExecutable: file,
    } });
    for await (const m of q) {
      if (m.type !== 'result') continue;
      if (m.subtype !== 'success' || m.is_error || typeof m.result !== 'string') break;
      return m.result;
    }
  } catch { /* The CLI error can hold private text: the caller gets one plain reason. */ } finally {
    signal?.removeEventListener('abort', stop);
  }
  throw new Error(signal?.aborted ? 'Stopped.' : STOPPED);
}

// The Codex SDK (0.178) has no ephemeral option, and its exec writes each thread to
// $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl. A one-shot call keeps no session: that file goes.
// The day folder can be local or UTC time, of the start or the end of the call.
export function dropCodexSession(home, id, days) {
  if (typeof id !== 'string' || !/^[\w-]{8,100}$/.test(id)) return;
  const folders = new Set(days.flatMap((t) => [[t.getFullYear(), t.getMonth() + 1, t.getDate()], [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]]
    .map(([y, m, d]) => path.join(home, 'sessions', String(y), String(m).padStart(2, '0'), String(d).padStart(2, '0')))));
  for (const dir of folders) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) if (n.startsWith('rollout-') && n.endsWith(`-${id}.jsonl`)) fs.rmSync(path.join(dir, n), { force: true });
  }
}

async function codex({ system, text, signal }, { Codex, binaries, codexHome }) {
  const Sdk = Codex ?? (await import('@openai/codex-sdk')).Codex;
  const env = agentEnv(process.env);
  const client = new Sdk({ codexPathOverride: binary('codex', binaries), env });
  const thread = client.startThread({ sandboxMode: 'read-only', skipGitRepoCheck: true, modelReasoningEffort: 'low',
    networkAccessEnabled: false, webSearchMode: 'disabled', workingDirectory: process.cwd() });
  const start = new Date();
  try {
    const turn = await thread.run(`${system}\n\n${text}`, { signal });
    if (typeof turn?.finalResponse === 'string') return turn.finalResponse;
  } catch { /* as above */ } finally {
    try { dropCodexSession(codexHome ?? env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), thread.id, [start, new Date()]); } catch { /* the answer still counts */ }
  }
  throw new Error(signal?.aborted ? 'Stopped.' : STOPPED);
}

// complete(provider, { system, text, signal, model, baseUrl }) -> the answer text. model and baseUrl: only for a compat
// provider (the settings values). deps for tests: query (Claude SDK), Codex (Codex SDK class), binaries
// (src/agent-binary.js), codexHome (the Codex data folder), getKey (compat: id -> key or null).
export async function complete(provider, request = {}, { binaries = agentBinaries(), ...deps } = {}) {
  checkProvider(provider);
  check(request ?? {});
  if (request.signal?.aborted) throw new Error('Stopped.');
  if (isCompat(provider)) return compat(provider, request, deps);
  return provider === 'codex' ? codex(request, { ...deps, binaries }) : claude(request, { ...deps, binaries });
}
