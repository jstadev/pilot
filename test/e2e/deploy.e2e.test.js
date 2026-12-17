// The deploy scripts end to end: deploy/update.sh apply against a real git repo and a signed manifest on disk, and
// deploy/release.sh --no-build with a test key. Everything lives in a temporary HOME; no service and no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './helper.mjs';
import { buildManifest, parseManifest } from '../../src/update.js';

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-deploy-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function keyPair(dir) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const keys = JSON.stringify({ schema: 1, keys: [{ id: 'test', ed25519: raw }] });
  const keyFile = path.join(dir, 'update.key');
  fs.writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  return { privateKey, keys, keyFile };
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

// A HOME with an installed Pilot (src/update.js and its key file), a source repo whose commit carries an install.sh
// that exits with `installStatus`, and a signed release manifest that names that commit.
function updateSetup(installStatus) {
  const home = tmp();
  const k = keyPair(home);
  const root = path.join(home, '.local/share/pilot');
  const repo = path.join(home, 'repo');
  for (const dir of [root, repo]) {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'deploy'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'src/update.js'), path.join(dir, 'src/update.js'));
    fs.writeFileSync(path.join(dir, 'src/update-keys.json'), k.keys);
  }
  fs.writeFileSync(path.join(repo, 'deploy/install.sh'), `touch "$HOME/installed"\nexit ${installStatus}\n`);
  git(home, 'init', '-q', '-b', 'main', repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'release');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const rel = path.join(home, 'release');
  fs.mkdirSync(rel);
  const release = (sha) => {
    const manifest = buildManifest(VERSION, [{ name: `pilot-${VERSION}-linux-x86_64.AppImage`, platform: 'linux-x64', sha256: 'a'.repeat(64), size: 1 }], new Date(), sha);
    fs.writeFileSync(path.join(rel, 'pilot-update.json'), manifest);
    fs.writeFileSync(path.join(rel, 'pilot-update.json.sig'), sign(null, Buffer.from(manifest), k.privateKey).toString('base64'));
  };
  release(commit);
  const env = { PATH: process.env.PATH, HOME: home, PILOT_REPO: 'test/pilot', PILOT_BRANCH: 'main', PILOT_GIT_URL: repo,
    PILOT_RELEASES: `file://${rel}`, PILOT_NODE: process.execPath, GIT_CONFIG_NOSYSTEM: '1' };
  const state = path.join(home, '.local/state/pilot');
  return { home, env, commit, root, release, repo, version: path.join(state, 'version'), status: path.join(state, 'update.json') };
}
const updateSh = (env, ...args) => spawnSync('bash', [path.join(ROOT, 'deploy/update.sh'), ...args], { env, encoding: 'utf8', timeout: 60000 });

test('update.sh apply: a failed install keeps the old version and ends the "applying" state', () => {
  const s = updateSetup(1);
  const r = updateSh(s.env, 'apply');
  assert.ok(fs.existsSync(path.join(s.home, 'installed')), r.stderr);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Pilot was not updated: the install failed\./);
  assert.equal(fs.existsSync(s.version), false, 'the failed install was recorded as the installed version');
  const status = JSON.parse(fs.readFileSync(s.status, 'utf8'));
  assert.equal(status.applying, undefined);
  assert.equal(status.available, true);
  assert.equal(status.latest, s.commit.slice(0, status.latest.length));
  // The next check offers the same update again.
  assert.equal(updateSh(s.env, 'check').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(s.status, 'utf8')).available, true);
});

test('update.sh apply: a good install records the signed commit, and check then finds nothing new', () => {
  const s = updateSetup(0);
  const r = updateSh(s.env, 'apply');
  assert.equal(r.status, 0, r.stderr);
  const v = fs.readFileSync(s.version, 'utf8').trim();
  assert.ok(v.length >= 7 && s.commit.startsWith(v), v);
  assert.equal(fs.readFileSync(path.join(s.root, 'deploy/install.sh'), 'utf8').includes('exit 0'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.status, 'utf8')), { available: false, current: v, latest: v });
});

test('update.sh: an unknown command is refused and changes nothing', () => {
  const s = updateSetup(0);
  const r = updateSh(s.env, '--rm');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: update.sh check\|apply/);
  assert.equal(fs.existsSync(s.status), false);
});

test('release.sh: only the x64 Linux names are linux-x64; an arm64 build stays out of the manifest', () => {
  const dir = tmp();
  const pub = path.join(dir, 'keys.json');
  const k = keyPair(dir);
  fs.writeFileSync(pub, k.keys);
  const build = path.join(dir, 'build');
  fs.mkdirSync(build);
  const x64 = [`pilot-${VERSION}-linux-x86_64.AppImage`, `pilot-${VERSION}-linux-amd64.deb`, `pilot-${VERSION}-linux-x64.pacman`];
  for (const n of [...x64, `pilot-${VERSION}-linux-arm64.AppImage`, `pilot-${VERSION}-linux-aarch64.pacman`]) fs.writeFileSync(path.join(build, n), n);
  const dist = path.join(dir, 'dist');
  const r = spawnSync('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build'], { encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PILOT_UPDATE_KEY: k.keyFile, PILOT_UPDATE_KEYS: pub, PILOT_DIST: dist, PILOT_BUILD: build } });
  assert.equal(r.status, 0, r.stderr);
  const m = parseManifest(fs.readFileSync(path.join(dist, VERSION, 'pilot-update.json')));
  assert.deepEqual(m.files.map((f) => f.name).sort(), [...x64].sort());
  assert.ok(m.files.every((f) => f.platform === 'linux-x64'));
});

test('update.sh check: a commit subject with a tab, quotes and a backslash keeps update.json valid', () => {
  const s = updateSetup(0);
  const repo = path.join(s.home, 'repo');
  fs.writeFileSync(path.join(repo, 'x'), '1');
  git(repo, 'add', 'x');
  const subject = 'Fix\t"quoted" C:\\path and {braces}';
  git(repo, 'commit', '-q', '-m', subject);
  s.release(git(repo, 'rev-parse', 'HEAD'));
  const r = updateSh(s.env, 'check');
  assert.equal(r.status, 0, r.stderr);
  const status = JSON.parse(fs.readFileSync(s.status, 'utf8'));
  assert.equal(status.available, true);
  assert.equal(status.notes, subject);
  assert.equal(typeof status.count, 'number');
});

test('update.sh check offers only the signed release: a newer unsigned branch head is not offered', () => {
  const s = updateSetup(0);
  assert.equal(updateSh(s.env, 'apply').status, 0);
  fs.writeFileSync(path.join(s.repo, 'docs.md'), 'more');
  git(s.repo, 'add', 'docs.md');
  git(s.repo, 'commit', '-q', '-m', 'docs only, not released');
  assert.equal(updateSh(s.env, 'check').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(s.status, 'utf8')).available, false, 'an unsigned head was offered');
  // A newer signed release is offered, with its own subject.
  s.release(git(s.repo, 'rev-parse', 'HEAD'));
  assert.equal(updateSh(s.env, 'check').status, 0);
  const st = JSON.parse(fs.readFileSync(s.status, 'utf8'));
  assert.equal(st.available, true);
  assert.equal(st.notes, 'docs only, not released');
  assert.equal(st.count, 1);
});

test('sign-mac.sh: refuses a missing folder, missing Apple files and a folder without Mac zips; changes nothing', () => {
  const dir = tmp();
  const run = (args, env = {}) => spawnSync('bash', [path.join(ROOT, 'deploy/sign-mac.sh'), ...args], { encoding: 'utf8', timeout: 20000,
    env: { ...process.env, APPLE_DIR: path.join(dir, 'apple'), DRY_RUN: '', ...env } });
  assert.equal(run([path.join(dir, 'nope')]).status, 2);
  fs.mkdirSync(path.join(dir, 'apple'));
  fs.writeFileSync(path.join(dir, 'apple', 'developer-id.key'), 'k');
  fs.writeFileSync(path.join(dir, 'apple', 'developer-id.cer'), 'c');
  const build = path.join(dir, 'build');
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(build, `pilot-${VERSION}-mac-arm64.zip`), 'PK');
  // Without DRY_RUN the Apple API key is required.
  const r = run([build]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /missing .*asc\.json|rcodesign is missing/);
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  const e = run([empty], { DRY_RUN: '1' });
  assert.equal(e.status, 1);
  assert.match(e.stderr, /no mac zips|rcodesign is missing/);
  assert.equal(fs.readFileSync(path.join(build, `pilot-${VERSION}-mac-arm64.zip`), 'utf8'), 'PK');
});
