// Signed updates (src/update.js) and the release script (deploy/release.sh): sign and verify, refusals, a real HTTP
// round trip on 127.0.0.1, and a real release.sh run that the app then accepts.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import * as u from '../src/update.js';

const ROOT = path.join(import.meta.dirname, '..');
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'pilot-update-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const sha = (b) => createHash('sha256').update(b).digest('hex');

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const dir = tmp();
  const keysFile = path.join(dir, 'keys.json');
  writeFileSync(keysFile, JSON.stringify({ schema: 1, keys: [{ id: 'test', ed25519: raw }] }));
  const keyFile = path.join(dir, 'update.key');
  writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  return { privateKey, keysFile, keyFile, keys: u.loadKeys(keysFile), dir };
}
const signText = (text, privateKey) => sign(null, Buffer.from(text), privateKey).toString('base64');

// A release on a fake feed: manifest, signature and files, served on 127.0.0.1 (redirects like GitHub's latest/download).
async function serve(routes) {
  const server = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404).end(); return; }
    if (r.redirect) { res.writeHead(302, { location: r.redirect }).end(); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(r);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, feed: u.loopbackFeed(base), close: () => new Promise((ok) => server.close(ok)) };
}

function release(version, files, privateKey, { sig } = {}) {
  const manifest = u.buildManifest(version, files.map(({ body, ...f }) => ({ ...f, sha256: f.sha256 ?? sha(body), size: f.size ?? body.length })));
  const routes = {
    [`/latest/download/${u.MANIFEST_NAME}`]: manifest,
    [`/latest/download/${u.SIGNATURE_NAME}`]: sig ?? signText(manifest, privateKey),
  };
  for (const f of files) routes[`/download/v${version}/${f.name}`] = f.body;
  return routes;
}

const APPIMAGE = Buffer.from('#!AppImage new build\n'.repeat(5000));
const appFile = (version, extra = {}) => ({ name: `pilot-${version}-linux-x86_64.AppImage`, platform: 'linux-x64', body: APPIMAGE, ...extra });

test('the shipped public key loads, and a manifest signed with its pair verifies', () => {
  const keys = u.loadKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].asymmetricKeyType, 'ed25519');
  const k = keyPair();
  const text = u.buildManifest('1.2.3', [{ name: 'pilot-1.2.3-win-x64.exe', platform: 'win32-x64', sha256: 'a'.repeat(64), size: 10 }]);
  u.verifySignature(Buffer.from(text), Buffer.from(signText(text, k.privateKey) + '\n'), k.keys);
  // The shipped key does not accept a signature of another key.
  assert.throws(() => u.verifySignature(Buffer.from(text), Buffer.from(signText(text, k.privateKey)), keys), /not signed by the Pilot update key/);
});

test('a bad signature is refused', () => {
  const k = keyPair();
  const text = u.buildManifest('1.2.3', [{ name: 'pilot-1.2.3-win-x64.exe', platform: 'win32-x64', sha256: 'a'.repeat(64), size: 10 }]);
  const good = Buffer.from(signText(text, k.privateKey), 'base64');
  const flipped = Buffer.from(good); flipped[10] ^= 1;
  assert.throws(() => u.verifySignature(Buffer.from(text), Buffer.from(flipped.toString('base64')), k.keys), /not signed/);
  // One changed byte of the manifest.
  assert.throws(() => u.verifySignature(Buffer.from(text.replace('1.2.3', '1.2.4')), Buffer.from(good.toString('base64')), k.keys), /not signed/);
  for (const bad of ['', 'not base64 !!', 'QUJD', 'A'.repeat(200)]) {
    assert.throws(() => u.verifySignature(Buffer.from(text), Buffer.from(bad), k.keys), /not readable/);
  }
  assert.throws(() => u.verifySignature(Buffer.from(text), Buffer.from(good.toString('base64')), []), /no update key/);
});

test('a damaged key file is refused; a missing one means no key', () => {
  const dir = tmp();
  const f = path.join(dir, 'k.json');
  for (const bad of ['{', '{"schema":2,"keys":[]}', '{"schema":1,"keys":[{"ed25519":"short"}]}', '{"schema":1}']) {
    writeFileSync(f, bad);
    assert.throws(() => u.loadKeys(f), u.UpdateError);
  }
  assert.deepEqual(u.loadKeys(path.join(dir, 'none.json')), []);
  rmSync(dir, { recursive: true });
});

test('the manifest parser takes schema 1 exactly', () => {
  const file = { name: 'pilot-1.0.0-win-x64.exe', platform: 'win32-x64', sha256: 'b'.repeat(64), size: 5 };
  const m = (o) => Buffer.from(JSON.stringify({ schema: 1, version: '1.0.0', published: '2026-12-16T21:00:00Z', files: [file], ...o }));
  assert.equal(u.parseManifest(m({})).version, '1.0.0');
  const bad = [
    Buffer.from('not json'), Buffer.from('[]'), m({ extra: 1 }), m({ schema: 2 }), m({ version: '1.0' }), m({ version: '01.0.0' }),
    m({ published: 'yesterday' }), m({ files: [] }), m({ files: [{ ...file, extra: 1 }] }), m({ files: [{ ...file, name: '../evil.exe' }] }),
    m({ files: [{ ...file, name: 'a/b.exe' }] }), m({ files: [{ ...file, name: 'pilot.sh' }] }), m({ files: [{ ...file, platform: 'linux-arm64' }] }),
    m({ files: [{ ...file, sha256: 'B'.repeat(64) }] }), m({ files: [{ ...file, size: 0 }] }), m({ files: [{ ...file, size: 3e9 }] }),
    m({ files: [{ ...file, size: '5' }] }), m({ files: [file, file] }),
  ];
  for (const b of bad) assert.throws(() => u.parseManifest(b), /manifest is not valid/, b.toString());
  assert.throws(() => u.buildManifest('1.0.0', [{ ...file, name: '..exe' }]), u.UpdateError);
});

test('versions: only X.Y.Z; the install kind follows the platform', () => {
  assert.deepEqual(u.parseVersion('1.20.3'), [1, 20, 3]);
  for (const bad of ['1.2', 'v1.2.3', '1.2.3-beta', '', null, 7]) assert.throws(() => u.parseVersion(bad), u.UpdateError);
  const win = tmp();
  writeFileSync(path.join(win, 'Uninstall Pilot.exe'), '');
  assert.equal(u.installKind({ platform: 'win32', env: {}, execPath: path.join(win, 'Pilot.exe') }), 'nsis');
  assert.equal(u.installKind({ platform: 'win32', env: {}, execPath: path.join(tmp(), 'Pilot.exe') }), null);
  assert.equal(u.installKind({ platform: 'darwin', env: {} }), 'zip');
  assert.equal(u.installKind({ platform: 'linux', env: { APPIMAGE: '/x/p.AppImage' } }), 'appimage');
  assert.equal(u.installKind({ platform: 'linux', env: {} }), null);
  assert.throws(() => u.loopbackFeed('https://example.com:443'), /127\.0\.0\.1/);
  assert.throws(() => u.loopbackFeed('http://10.0.0.1:80'), /127\.0\.0\.1/);
});

test('check and download over HTTP: available, verified file on disk, 0600', async () => {
  const k = keyPair();
  const s = await serve(release('1.4.0', [appFile('1.4.0'), { name: 'pilot-1.4.0-win-x64.exe', platform: 'win32-x64', body: Buffer.from('MZ installer') }], k.privateKey));
  try {
    const found = await u.check({ current: '1.3.9', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys });
    assert.equal(found.status, 'available');
    assert.equal(found.version, '1.4.0');
    assert.equal(found.file.name, 'pilot-1.4.0-linux-x86_64.AppImage');
    const dir = path.join(tmp(), 'updates');
    const seen = [];
    const file = await u.download(found, dir, { feed: s.feed, onProgress: (got, total) => seen.push([got, total]) });
    assert.deepEqual(readFileSync(file), APPIMAGE);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(seen.at(-1), [APPIMAGE.length, APPIMAGE.length]);
    assert.deepEqual(readdirSync(dir), [path.basename(file)]);
    // The Windows build of the same release, by kind.
    const win = await u.check({ current: '1.3.9', platform: 'win32-x64', kind: 'nsis', feed: s.feed, keys: k.keys });
    assert.equal(win.file.name, 'pilot-1.4.0-win-x64.exe');
    // No build of this kind; the same version; no key.
    assert.equal((await u.check({ current: '1.3.9', platform: 'darwin-arm64', kind: 'zip', feed: s.feed, keys: k.keys })).status, 'no_build');
    assert.equal((await u.check({ current: '1.4.0', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys })).status, 'up_to_date');
    assert.equal((await u.check({ current: '1.3.9', feed: s.feed, keys: [] })).status, 'no_key');
  } finally { await s.close(); }
});

test('a downgrade is refused', async () => {
  const k = keyPair();
  const s = await serve(release('1.2.0', [appFile('1.2.0')], k.privateKey));
  try {
    await assert.rejects(u.check({ current: '1.10.0', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys }), /older version/);
    await assert.rejects(u.check({ current: 'bad', feed: s.feed, keys: k.keys }), /not a version/);
  } finally { await s.close(); }
});

test('a forged manifest (bad signature) is refused before anything in it is used', async () => {
  const k = keyPair();
  const other = keyPair();
  const routes = release('9.0.0', [appFile('9.0.0')], other.privateKey);
  const s = await serve(routes);
  try {
    await assert.rejects(u.check({ current: '1.0.0', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys }), /not signed by the Pilot update key/);
  } finally { await s.close(); }
});

test('a file with the wrong hash or size is refused and leaves no file', async () => {
  const k = keyPair();
  for (const [extra, re] of [
    [{ sha256: 'c'.repeat(64) }, /does not match the signed manifest/],
    [{ size: APPIMAGE.length - 1 }, /larger than the signed manifest/],
    [{ size: APPIMAGE.length + 1 }, /stopped early/],
  ]) {
    const s = await serve(release('2.0.0', [appFile('2.0.0', extra)], k.privateKey));
    try {
      const found = await u.check({ current: '1.0.0', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys });
      const dir = tmp();
      await assert.rejects(u.download(found, dir, { feed: s.feed }), re);
      assert.deepEqual(readdirSync(dir), []);
    } finally { await s.close(); }
  }
  // A download needs an available check result of the same feed.
  const dir = tmp();
  await assert.rejects(u.download({ status: 'up_to_date' }, dir), /no verified update/);
  await assert.rejects(u.download({ status: 'available', version: '2.0.0', file: { name: '../x.AppImage', sha256: 'a'.repeat(64), size: 1, url: 'x' } }, dir), /no verified update/);
});

test('redirects go only to allowed origins', async () => {
  const k = keyPair();
  const routes = release('3.0.0', [appFile('3.0.0')], k.privateKey);
  routes[`/latest/download/${u.MANIFEST_NAME}`] = { redirect: 'http://127.0.0.2:9/evil.json' };
  const s = await serve(routes);
  try {
    await assert.rejects(u.check({ current: '1.0.0', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys }), /Refused a download from http:\/\/127\.0\.0\.2:9/);
  } finally { await s.close(); }
  const gh = u.githubFeed();
  assert.ok(gh.manifestUrl.startsWith('https://github.com/jstadev/pilot/releases/latest/download/'));
  assert.ok(![...gh.origins].some((o) => !o.startsWith('https://')));
});

test('install: an AppImage replaces itself atomically; Windows starts the silent installer; bad input refused', async () => {
  const dir = tmp();
  const current = path.join(dir, 'Pilot.AppImage');
  writeFileSync(current, 'old');
  const file = path.join(dir, 'pilot-2.0.0-linux-x86_64.AppImage');
  writeFileSync(file, 'new build');
  assert.deepEqual(await u.install(file, 'appimage', { appImage: current }), { action: 'restart', path: current });
  assert.equal(readFileSync(current, 'utf8'), 'new build');
  assert.equal(statSync(current).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(dir).sort(), ['Pilot.AppImage', 'pilot-2.0.0-linux-x86_64.AppImage']);
  // A folder it cannot write: the running file stays.
  if (process.getuid?.() !== 0) {
    chmodSync(dir, 0o500);
    await assert.rejects(u.install(file, 'appimage', { appImage: current }), /unchanged/);
    chmodSync(dir, 0o700);
  }
  await assert.rejects(u.install(file, 'appimage', { appImage: undefined }), /not an AppImage/);
  await assert.rejects(u.install(file, 'nsis', {}), /does not fit/);
  await assert.rejects(u.install('relative.exe', 'nsis', {}), /does not fit/);
  const calls = [];
  const exe = path.join(dir, 'pilot-2.0.0-win-x64.exe');
  const res = await u.install(exe, 'nsis', { spawn: (cmd, args, opts) => { calls.push([cmd, args, opts.detached, opts.stdio]); return { unref() {} }; } });
  assert.deepEqual(res, { action: 'quit' });
  assert.deepEqual(calls, [[exe, ['--updated', '/S', '--force-run'], true, 'ignore']]);
  const zip = path.join(dir, 'pilot-2.0.0-mac-arm64.zip');
  assert.deepEqual(await u.install(zip, 'zip', {}), { action: 'reveal', path: zip });
  rmSync(dir, { recursive: true });
});

test('release.sh signs the installers it finds, and the app accepts that release over HTTP', async (t) => {
  const k = keyPair();
  const build = tmp();
  const files = {
    [`pilot-${VERSION}-linux-x86_64.AppImage`]: APPIMAGE,
    [`pilot-${VERSION}-linux-amd64.deb`]: Buffer.from('deb'),
    [`pilot-${VERSION}-win-x64.exe`]: Buffer.from('MZ nsis'),
    [`pilot-${VERSION}-win-x64.zip`]: Buffer.from('PK win'),
    [`pilot-${VERSION}-mac-arm64.zip`]: Buffer.from('PK mac arm'),
    [`pilot-${VERSION}-win-x64.exe.blockmap`]: Buffer.from('skip'),
    'builder-debug.yml': Buffer.from('skip'),
  };
  for (const [n, b] of Object.entries(files)) writeFileSync(path.join(build, n), b);
  const dist = tmp();
  const env = { ...process.env, PILOT_UPDATE_KEY: k.keyFile, PILOT_UPDATE_KEYS: k.keysFile, PILOT_DIST: dist, PILOT_BUILD: build,
    APPLE_DIR: tmp(), PILOT_MAC_UNSIGNED: '' };
  const run = promisify(execFile);
  // A Mac zip without a Developer ID stops the release: unsigned, macOS shows its "Not Opened" dialog.
  await assert.rejects(run('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build'], { env }), /no Developer ID/);
  assert.equal(readdirSync(dist).filter((n) => n === VERSION).length, 0);
  env.PILOT_MAC_UNSIGNED = 'raw';
  const { stdout, stderr } = await run('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build'], { env });
  assert.match(stderr, /mac zips stay as built/);
  assert.match(stdout, /release: /);
  const out = path.join(dist, VERSION);
  const names = readdirSync(out).sort();
  assert.deepEqual(names, ['SHA256SUMS', 'pilot-update.json', 'pilot-update.json.sig', ...Object.keys(files).filter((n) => n.startsWith('pilot-') && !n.endsWith('.blockmap'))].sort());
  const manifest = u.parseManifest(readFileSync(path.join(out, 'pilot-update.json')));
  assert.deepEqual(manifest.files.map((f) => f.platform).sort(), ['darwin-arm64', 'linux-x64', 'linux-x64', 'win32-x64', 'win32-x64']);
  assert.equal(manifest.files.find((f) => f.name.endsWith('.AppImage')).sha256, sha(APPIMAGE));
  // A second run for the same version is refused; a wrong key is refused.
  await assert.rejects(run('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build'], { env }), /exists already/);
  const other = keyPair();
  await assert.rejects(run('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build'], { env: { ...env, PILOT_DIST: tmp(), PILOT_UPDATE_KEY: other.keyFile } }), /does not verify/);
  await assert.rejects(run('bash', [path.join(ROOT, 'deploy/release.sh'), '--no-build', 'bsd'], { env }), /usage/);

  // Serve the release folder like GitHub: latest/download and download/v<version>.
  const routes = {};
  for (const n of names) {
    const body = readFileSync(path.join(out, n));
    routes[`/download/v${VERSION}/${n}`] = body;
    if (n.startsWith('pilot-update')) routes[`/latest/download/${n}`] = body;
  }
  const s = await serve(routes);
  t.after(() => s.close());
  const found = await u.check({ current: '0.0.1', platform: 'linux-x64', kind: 'appimage', feed: s.feed, keys: k.keys });
  assert.equal(found.status, 'available');
  const file = await u.download(found, path.join(tmp(), 'dl'), { feed: s.feed });
  assert.deepEqual(readFileSync(file), APPIMAGE);
  assert.ok(existsSync(path.join(out, 'SHA256SUMS')));
});
