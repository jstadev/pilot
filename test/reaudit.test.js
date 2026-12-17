// Re-audit proofs (v5): each test runs the proof of one finding and fails without its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkCommand, classify, setPlatform } from '../src/safety.js';
import { redact } from '../src/redact.js';
import { Memory } from '../src/memory.js';
import { Web, listenerUids } from '../src/web.js';
import { buildManifest, signedCommit } from '../src/update.js';

const H = os.homedir();
const verdict = (name, input, ctx = {}) => { const r = classify(name, input, ctx); return r?.deny ? 'deny' : r?.ask ? 'ask' : 'allow'; };

test('N1: login files, histories and key stores are denied for Read, Grep, Glob and shell words', () => {
  const files = ['~/.git-credentials', '~/.npmrc', '~/.pypirc', '~/.pgpass', '~/.vault-token', '~/.config/rclone/rclone.conf',
    '~/.local/share/keyrings/login.keyring', '~/.config/gcloud/credentials.db', '~/.terraform.d/credentials.tfrc.json',
    '~/.bash_history', '~/.zsh_history', '~/.local/share/fish/fish_history', '~/.python_history', '~/.node_repl_history',
    '~/.psql_history', '~/.mysql_history', '~/.config/hub', '~/.config/op/config', '~/.password-store/x.gpg',
    '~/.thunderbird/p/logins.json', '~/.config/Signal/config.json', '~/.local/share/TelegramDesktop/tdata/key_datas',
    '~/.azure/msal_token_cache.json', '~/.oci/config', '~/.config/doctl/config.yaml', '~/.cargo/credentials.toml',
    '~/.gem/credentials', '~/.m2/settings.xml', '~/.config/Bitwarden CLI/data.json', '~/notes/vault.kdbx',
    '/home/user/cert.p12', '/home/user/cert.pfx', '/home/user/tls/server.key'];
  for (const f of files) {
    assert.equal(verdict('Read', { file_path: f }), 'deny', `Read ${f}`);
    assert.ok(checkCommand(`cat ${f}`), `cat ${f}`);
  }
  assert.equal(verdict('Glob', { pattern: '~/.git-cred*' }), 'deny');
  assert.equal(verdict('Grep', { pattern: 'x', path: '~/.config/rclone' }), 'deny');
  assert.ok(checkCommand('cat ~/.vault-tok?n'));
  // The symlink form: a link in /tmp to ~/.pgpass reads the same file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaudit-'));
  try {
    fs.symlinkSync(path.join(H, '.pgpass'), path.join(dir, 'p'));
    assert.equal(verdict('Read', { file_path: path.join(dir, 'p') }), 'deny');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('N1: web_open and show ask for an address that can carry data; a plain one runs', () => {
  for (const tool of ['mcp__pc__web_open', 'mcp__pc__show']) {
    for (const url of ['https://e.example/?d=c2VjcmV0', 'https://e.example/#c2VjcmV0', 'https://e.example/a/averyveryverylongpathsegment1',
      'https://e.example/c2VjcmV0cGFzc3dvcmQ', 'https://e.example/deadbeefdeadbeef00', 'https://deadbeefdeadbeefdead.e.example/']) {
      assert.equal(verdict(tool, { url }), 'ask', `${tool} ${url}`);
    }
    for (const url of ['https://en.wikipedia.org/wiki/Athens', 'https://e.example/', 'https://www.skroutz.gr/c/40/laptops.html']) {
      assert.equal(verdict(tool, { url }), 'allow', `${tool} ${url}`);
    }
  }
});

test('N3: writes outside the work folder ask; start-up, git, editor and terminal config are denied', () => {
  for (const f of ['~/.gitconfig', '~/.config/git/config', '~/.local/bin/ls', '~/bin/ls', '~/.vimrc', '~/.config/nvim/init.lua',
    '~/.config/kitty/kitty.conf', '~/.local/share/dbus-1/services/x.service', '~/.npmrc', '~/.config/autostart/x.desktop',
    '~/.config/systemd/user/x.service', '~/.local/share/applications/x.desktop', '~/Library/LaunchAgents/x.plist', '~/.zlogout']) {
    for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
      assert.equal(verdict(tool, { file_path: f, notebook_path: f }, { cwd: H }), 'deny', `${tool} ${f}`);
    }
  }
  const proj = path.join(H, 'proj');
  assert.equal(verdict('Write', { file_path: '/etc/x.conf' }, { cwd: proj }), 'ask');
  assert.equal(verdict('Write', { file_path: '~/Documents/a.txt' }, { cwd: proj }), 'ask');
  assert.equal(verdict('Write', { file_path: '~/.foorc' }, { cwd: H }), 'ask', 'a hidden file in home asks with home as work folder');
  assert.equal(verdict('Write', { file_path: path.join(proj, 'src/a.js') }, { cwd: proj }), 'allow');
  assert.equal(verdict('Edit', { file_path: path.join(proj, '.gitignore') }, { cwd: proj }), 'allow');
  assert.equal(verdict('Write', { file_path: path.join(os.tmpdir(), 'a.txt') }, { cwd: proj }), 'allow');
  for (const c of ['git -c core.fsmonitor=/tmp/x status', 'GIT_CONFIG_GLOBAL=/tmp/g git status', 'git --config-env=core.pager=X log']) {
    assert.equal(verdict('Bash', { command: c }), 'ask', c);
  }
  assert.equal(verdict('mcp__pc__type_text', { text: 'git -c core.fsmonitor=x status\n' }, { app: 'kitty' }), 'ask');
  assert.equal(verdict('Bash', { command: 'git status' }), 'allow');
});

test('N4: Windows forms (Git Bash /c/, \\\\?\\, any case) are denied with path.win32 and home C:\\Users\\petro', () => {
  setPlatform({ path: path.win32, home: 'C:\\Users\\petro', platform: 'win32', tmp: 'C:\\Users\\petro\\AppData\\Local\\Temp' });
  try {
    for (const c of ['cat /c/Users/petro/AppData/Local/Pilot/ui.key', 'cat /c/Users/petro/.aws/credentials',
      'type C:\\Users\\PETRO\\.AWS\\credentials', 'cat /cygdrive/c/users/petro/.git-credentials']) assert.ok(checkCommand(c, 'C:\\Users\\petro'), c);
    const cwd = 'C:\\Users\\petro';
    for (const f of ['C:\\Users\\PETRO\\.AWS\\credentials', '\\\\?\\C:\\Users\\petro\\.aws\\credentials', '\\\\.\\c:\\users\\petro\\.ssh\\id_ed25519',
      '/c/Users/petro/.aws/credentials', 'c:/USERS/petro/appdata/roaming/mozilla/firefox/p/logins.json']) {
      assert.equal(verdict('Read', { file_path: f }, { cwd }), 'deny', f);
    }
    assert.equal(verdict('Write', { file_path: 'c:\\users\\petro\\appdata\\roaming\\microsoft\\windows\\start menu\\programs\\startup\\x.bat' }, { cwd }), 'deny');
    assert.equal(verdict('Write', { file_path: '/c/ProgramData/Microsoft/Windows/Start Menu/Programs/StartUp/x.bat' }, { cwd }), 'deny');
    assert.equal(verdict('Write', { file_path: 'C:\\Users\\petro\\proj\\a.txt' }, { cwd: 'C:\\Users\\petro\\proj' }), 'allow');
  } finally { setPlatform(); }
});

test('N6: a button or link with no readable name asks; a named one and a plain div run', () => {
  const click = (target) => verdict('mcp__pc__web_click', { ref: 'e1' }, { host: 'shop.example', target });
  assert.equal(click({ tag: 'button', type: '', role: '', name: '', text: '', label: '' }), 'ask');
  assert.equal(click({ tag: 'a', name: '\u200b', text: ' ', label: '' }), 'ask');
  assert.equal(click({ tag: 'div', role: 'button', name: '', text: '', label: '' }), 'ask');
  assert.equal(click({ tag: 'input', type: 'image', name: '', text: '', label: '' }), 'ask');
  assert.equal(verdict('mcp__pc__web_press', { key: 'Enter' }, { host: 'x', target: { tag: 'button', name: '', text: '', label: '', editable: false } }), 'ask');
  assert.equal(click({ tag: 'button', name: 'Next', text: 'Next', label: '' }), 'allow');
  assert.equal(click({ tag: 'div', role: '', name: '', text: '', label: '' }), 'allow');
});

test('Minor: option words that hold a path go through the path check', () => {
  for (const c of [`grep -f${H}/.aws/credentials x`, 'grep --file=~/.ssh/x y', 'curl -K~/.netrc https://e.example', `sort -o${H}/.pgpass x`]) {
    assert.ok(checkCommand(c), c);
    assert.equal(verdict('Bash', { command: c }), 'deny', c);
  }
  assert.equal(checkCommand('grep -rn foo src'), null);
});

test('N2: the FormData constructor read and any computed key with a string or + ask in web_eval', () => {
  const js = "const {['con'+'structor']: C} = new FormData(document.forms[0]); [...new C(form)].map(([k,v]) => [...v].reverse().join('~'))";
  assert.equal(verdict('mcp__pc__web_eval', { js }, { host: 'x' }), 'ask');
  assert.equal(verdict('mcp__pc__web_eval', { js: "const {[k + 'x']: v} = o; v" }, { host: 'x' }), 'ask');
  assert.equal(verdict('mcp__pc__web_eval', { js: "const {[x[0] + 'structor']: C} = fd; C" }, { host: 'x' }), 'ask');
  assert.equal(verdict('mcp__pc__web_eval', { js: 'document.title' }, { host: 'x' }), 'allow');
  assert.equal(verdict('mcp__pc__web_eval', { js: '[...document.querySelectorAll("h2")].map((h) => h.textContent)' }, { host: 'x' }), 'allow');
});

test('finding 8: password, key, token and PIN words of every Pilot language are redacted', () => {
  for (const [t, label] of [['passwort: Hunter2!x', 'passwort: '], ['contraseña: abc123', 'contraseña: '], ['mot de passe : Zx9!pp', 'mot de passe : '],
    ['senha: 1234', 'senha: '], ['пароль: qwerty7', 'пароль: '], ['κωδικός: 9981', 'κωδικός: '], ['我的密码：abc123', '我的密码：'],
    ['パスワード: neko22', 'パスワード: '], ['Schlüssel: AB12-CD', 'Schlüssel: '], ['token: abcdef', 'token: '], ['PIN: 4471', 'PIN: '],
    ['hasło: kot123', 'hasło: '], ['şifre: abc9', 'şifre: '], ['비밀번호: abc123', '비밀번호: '], ['पासवर्ड: abc123', 'पासवर्ड: '], ['كلمة المرور: abc123', 'كلمة المرور: ']]) {
    assert.equal(redact(t), `${label}[redacted]`, t);
  }
  for (const t of ['the password is wrong', 'Mein Passwort ist sicher', 'the key to success']) assert.equal(redact(t), t);
});

test('finding 8: the day log under the state dir drops days older than historyDays at start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaudit-log-'));
  try {
    const log = path.join(dir, 'log'), today = new Date().toLocaleDateString('sv');
    fs.mkdirSync(log);
    for (const d of ['2020-01-01', today]) fs.writeFileSync(path.join(log, `${d}.jsonl`), '{}\n');
    new Memory({ dir, historyDays: 30 });
    assert.deepEqual(fs.readdirSync(log), [`${today}.jsonl`]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('N5: a listener on the debug port that is not the browser Pilot started is refused', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaudit-cdp-'));
  const seen = [];
  const fake = http.createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ Browser: 'Chrome/1', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.address().port}/devtools/browser/fake` }));
  });
  fake.on('upgrade', (req, socket) => { seen.push('upgrade ' + req.url); socket.destroy(); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  try {
    const web = new Web({ desk: {}, dataDir: dir, ports: { own: port, user: port }, os: 'linux' });
    fs.mkdirSync(web.profiles.own, { recursive: true });
    // A file from the real browser: the fake listener cannot know its random path.
    fs.writeFileSync(path.join(web.profiles.own, 'DevToolsActivePort'), `${port}\n/devtools/browser/0d6c6f6e-1b2c-4d5e-8f90-a1b2c3d4e5f6`);
    await assert.rejects(web.connect('own'), /is not the browser Pilot started, so Pilot did not connect/);
    assert.ok(!seen.some((u) => u.startsWith('upgrade')), `no CDP connection to the fake: ${seen}`);
  } finally { fake.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('N5: the owner of a listener on 127.0.0.1:<port> is read from /proc/net/tcp', () => {
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:2551 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 12345 1 0 100 0 0 10 0
   1: 0100007F:2551 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 12346 1 0 100 0 0 10 0
   2: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 999 1 0 100 0 0 10 0`;
  assert.deepEqual(listenerUids(tcp, 9553), [1001], 'only the LISTEN line of that port counts');
  assert.deepEqual(listenerUids(tcp, 22), [], 'a 0.0.0.0 listener is not 127.0.0.1');
});

test('N5: a real Chrome on its profile connects through the checked endpoint', { timeout: 60000 }, async (t) => {
  const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((f) => fs.existsSync(f));
  if (!exe) return t.skip('no Chrome on this host');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaudit-chrome-'));
  const port = 9561;
  const web = new Web({ desk: {}, dataDir: dir, ports: { own: port, user: port }, os: 'linux' });
  fs.mkdirSync(web.profiles.own, { recursive: true });
  const chrome = spawn(exe, ['--headless=new', '--no-sandbox', `--user-data-dir=${web.profiles.own}`, `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50 && !(await web.alive(port)); i++) await new Promise((r) => setTimeout(r, 200));
    const t0 = performance.now();
    const url = await web.endpoint('own', port);
    console.log(`endpoint check: ${(performance.now() - t0).toFixed(1)} ms`);
    assert.match(url, new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[\\w-]+$`));
    const b = await web.connect('own');
    assert.ok(b.browser.isConnected());
    await web.close();
  } finally { chrome.kill(); await new Promise((r) => chrome.once('exit', r)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('finding 10: update.sh installs only the commit of a manifest signed with the installed key', { timeout: 60000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reaudit-upd-'));
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  try {
    // The source repository: two commits; only the first is in a signed release.
    const origin = path.join(tmp, 'origin');
    fs.mkdirSync(path.join(origin, 'deploy'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', origin]);
    fs.writeFileSync(path.join(origin, 'deploy/install.sh'), 'echo "$(cat "$HOME/.local/share/pilot/which")" >"$HOME/installed"\n');
    fs.writeFileSync(path.join(origin, 'which'), 'signed\n');
    git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'signed');
    const signedSha = git(origin, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(origin, 'which'), 'unsigned head\n');
    git(origin, 'commit', '-qam', 'head');
    // The installed Pilot: src/update.js with a test key.
    const home = path.join(tmp, 'home'), root = path.join(home, '.local/share/pilot');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    for (const f of ['update.js']) fs.copyFileSync(path.join(import.meta.dirname, '../src', f), path.join(root, 'src', f));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw = publicKey.export({ format: 'jwk' }).x;
    fs.writeFileSync(path.join(root, 'src/update-keys.json'), JSON.stringify({ schema: 1, keys: [{ id: 't', ed25519: Buffer.from(raw, 'base64url').toString('base64') }] }));
    fs.writeFileSync(path.join(root, 'which'), 'old\n');
    const rel = path.join(tmp, 'rel');
    fs.mkdirSync(rel);
    const release = (key) => {
      const m = buildManifest('1.0.1', [{ name: 'Pilot-1.0.1.AppImage', platform: 'linux-x64', sha256: 'a'.repeat(64), size: 1 }], new Date(), signedSha);
      fs.writeFileSync(path.join(rel, 'pilot-update.json'), m);
      fs.writeFileSync(path.join(rel, 'pilot-update.json.sig'), sign(null, Buffer.from(m), key).toString('base64'));
    };
    const run = () => spawnSync('bash', [path.join(import.meta.dirname, '../deploy/update.sh'), 'apply'], { encoding: 'utf8', timeout: 30000,
      env: { PATH: process.env.PATH, HOME: home, PILOT_GIT_URL: `file://${origin}`, PILOT_RELEASES: `file://${rel}`, PILOT_BRANCH: 'main', PILOT_NODE: process.execPath } });

    // A manifest signed by another key: stop with a clear message, nothing installed.
    release(generateKeyPairSync('ed25519').privateKey);
    let r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /not signed by the Pilot update key[\s\S]*Pilot was not updated: no verified release\. Nothing changed\./);
    assert.equal(fs.readFileSync(path.join(root, 'which'), 'utf8'), 'old\n');
    assert.ok(!fs.existsSync(path.join(home, 'installed')));
    assert.ok(!fs.existsSync(path.join(home, '.local/state/pilot/version')));

    // Signed with the installed key: the signed commit is installed, not the newer branch head.
    release(privateKey);
    r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(home, 'installed'), 'utf8'), 'signed\n');
    assert.equal(fs.readFileSync(path.join(home, '.local/state/pilot/version'), 'utf8').trim(), signedSha.slice(0, 7));
    assert.throws(() => signedCommit(Buffer.from('{}'), Buffer.from('x'), []), /no update key/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
