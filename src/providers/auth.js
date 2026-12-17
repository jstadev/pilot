import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { agentBinaries } from '../agent-binary.js';
import { byId, isCompat } from './catalog.js';
import { getKey, removeKey, setKey } from './keys.js';

export const authEvents = new EventEmitter();
// The Claude API key lives in the keys store (keys.js), so it survives a restart. Never in process.env or settings.
// The argument (the env of the agent) stays for the callers; one key serves every Claude profile.
export const claudeKey = () => getKey('claude') ?? undefined;
export const subscriptionsEnabled = () => process.env.PILOT_SUBSCRIPTION_LOGIN !== '0';
export const loginMethods = () => subscriptionsEnabled() ? ['subscription', 'apiKey'] : ['apiKey'];
const signedOut = () => ({ signedIn: false, method: null, account: null });
const signedIn = (method, account = null) => ({ signedIn: true, method, account });

export function checkProvider(provider) {
  if (typeof provider !== 'string' || !byId(provider)) throw new Error('Unknown agent provider.');
}

// The env names an agent process gets (audit finding 12): system, locale, desktop and network setup. Keys, tokens and
// sockets such as SSH_AUTH_SOCK stay out. Windows names match in any case.
const ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'DISPLAY',
  'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMDRIVE', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS', 'COMSPEC', 'PATHEXT', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE',
  'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
const envAllowed = (k) => ENV_NAMES.has(k.toUpperCase()) || /^(?:LC_|XDG_|PROCESSOR_)/i.test(k);

export function agentEnv(base, own) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (envAllowed(k) && typeof v === 'string') env[k] = v;
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'SWAYSOCK', 'HYPRLAND_INSTANCE_SIGNATURE']) delete env[k];
  // The agent CLIs send no telemetry, error reports or update checks of their own (docs/PRIVACY.md).
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (own) {
    env.WAYLAND_DISPLAY = own.WAYLAND_DISPLAY;
    env.SWAYSOCK = own.SWAYSOCK;
  }
  return env;
}

export function claudeEnv(base, own) {
  const env = agentEnv(base, own);
  if (!env.CLAUDE_CONFIG_DIR) {
    // Match the desktop's selected account, falling back to the default Claude login.
    try {
      const home = execFileSync('omarchy-agent-account-home', ['claude'], {
        env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (home) env.CLAUDE_CONFIG_DIR = home;
    } catch { /* no account selector */ }
  }
  return env;
}

// The native CLI of the provider: from node_modules in a dev tree, else downloaded on first use (src/agent-binary.js).
async function command(provider, args) {
  const file = await agentBinaries().ensure(provider);
  return provider === 'codex' ? [file, ...args] : [file, 'auth', ...args];
}

// Read only complete URLs. Both CLIs can split one line across chunks and write to stderr.
function loginUrl(provider, output) {
  const hosts = provider === 'claude' ? ['claude.ai', 'platform.claude.com', 'console.anthropic.com'] : ['auth.openai.com'];
  for (const m of stripVTControlCharacters(output).matchAll(/https:\/\/[^\s]+(?=\s)/g)) {
    try {
      const url = new URL(m[0]);
      if (hosts.includes(url.hostname) && !url.username && !url.password && !url.port) return url.href;
    } catch { /* skip malformed output */ }
  }
}

async function run(provider, args, { apiKey, onUrl, signal } = {}) {
  const env = provider === 'claude' ? claudeEnv(process.env) : agentEnv(process.env);
  if (onUrl) env.BROWSER = 'false';
  const [file, ...argv] = await command(provider, args);
  const login = args[0] === 'login' && args[1] !== 'status' && !apiKey;
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, { env, windowsHide: true, timeout: login ? 300000 : 15000, signal });
    const fail = () => {
      child.kill();
      reject(new Error(signal?.aborted ? 'Sign-in cancelled.' : 'The sign-in command failed.'));
    };
    let stdout = '', stderr = '', opened = false;
    function read(data, err) {
      if (err) stderr += data;
      else stdout += data;
      if (stdout.length + stderr.length > 65536) return fail();
      if (!onUrl || opened) return;
      const url = loginUrl(provider, stdout) || loginUrl(provider, stderr);
      if (url) {
        opened = true;
        Promise.resolve().then(() => onUrl(url)).catch(fail);
      }
    }
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.setEncoding('utf8').on('data', (data) => read(data, false));
    child.stderr.setEncoding('utf8').on('data', (data) => read(data, true));
    child.on('close', (code) => {
      if (code === null || signal?.aborted) return fail();
      resolve({ code, stdout, stderr });
    });
    if (!login) child.stdin.end(apiKey ? apiKey + '\n' : '');
  });
}

// A provider of the Pilot agent loop: signed in with a stored key, or without one when the key is not required.
function compatStatus(provider) {
  if (getKey(provider)) return signedIn('apiKey');
  return byId(provider).key === 'required' ? signedOut() : signedIn(null);
}

export async function loginStatus(provider) {
  checkProvider(provider);
  if (isCompat(provider)) return compatStatus(provider);
  if (provider === 'claude' && claudeKey()) return signedIn('apiKey');
  const claude = provider === 'claude';
  const { code, stdout, stderr } = await run(provider, claude ? ['status', '--json'] : ['login', 'status']);
  if (claude) {
    let status;
    try { status = JSON.parse(stdout); } catch { throw new Error('Cannot read Claude sign-in status.'); }
    if (!status.loggedIn) return signedOut();
    if (status.authMethod === 'apiKey') return signedIn('apiKey');
    if (!subscriptionsEnabled()) return signedOut();
    return signedIn('subscription', typeof status.email === 'string' ? status.email : null);
  }
  const text = stripVTControlCharacters(stdout + '\n' + stderr);
  if (/^Not logged in/im.test(text)) return signedOut();
  if (code === 0 && /^(?:Logged in using an API key|API key configured)/im.test(text)) return signedIn('apiKey');
  if (code === 0 && /^(?:Logged in (?:using|with) ChatGPT|ChatGPT account)/im.test(text)) {
    return subscriptionsEnabled() ? signedIn('subscription') : signedOut();
  }
  throw new Error('Cannot read ChatGPT sign-in status.');
}

export async function login(provider, { method, apiKey, onUrl, signal } = {}) {
  checkProvider(provider);
  const p = byId(provider);
  if (isCompat(provider) && method !== 'apiKey') throw new Error(`${p.name} signs in with an API key only.`);
  if (!loginMethods().includes(method)) throw new Error('Sign-in method unavailable.');
  if (onUrl !== undefined && typeof onUrl !== 'function') throw new Error('Invalid sign-in callback.');
  if (method === 'apiKey') {
    if (typeof apiKey !== 'string' || !/^[!-~]{8,400}$/.test(apiKey)) throw new Error('Enter a valid API key.');
    if (p.key === 'none') throw new Error(`${p.name} needs no API key.`);
    if (provider !== 'codex') {
      setKey(provider, apiKey);
      authEvents.emit(provider);
      return signedIn('apiKey');
    }
    const { code } = await run(provider, ['login', '--with-api-key'], { apiKey, signal });
    if (code) throw new Error('Could not save the ChatGPT API key.');
  } else {
    const args = provider === 'claude' ? ['login', '--claudeai'] : ['login'];
    const { code } = await run(provider, args, { onUrl, signal });
    if (code) throw new Error('Sign-in failed. Try again.');
    if (provider === 'claude') removeKey('claude');
  }
  authEvents.emit(provider);
  return loginStatus(provider);
}

export async function logout(provider) {
  checkProvider(provider);
  if (provider !== 'codex') removeKey(provider);
  authEvents.emit(provider);
  if (isCompat(provider)) return;
  const { code } = await run(provider, ['logout']);
  if (code) throw new Error('Sign-out failed. Try again.');
}
