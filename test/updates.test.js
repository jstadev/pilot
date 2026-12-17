// The update wiring of the app (app/updates.js) against a real signed release on a 127.0.0.1 feed (src/update.js
// loopbackFeed): a found update, a refused signature, the setting off, one check at a time, a refused download.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { updater } from '../app/updates.js';
import * as u from '../src/update.js';

const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'pilot-updates-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const sha = (b) => createHash('sha256').update(b).digest('hex');

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const file = path.join(tmp(), 'keys.json');
  writeFileSync(file, JSON.stringify({ schema: 1, keys: [{ id: 't', ed25519: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64') }] }));
  return { privateKey, keys: u.loadKeys(file) };
}

const BODY = Buffer.from('#!AppImage 1.4.0\n'.repeat(4000));
const NAME = 'pilot-1.4.0-linux-x86_64.AppImage';
// A release 1.4.0 served like GitHub; `requests` counts every request.
async function serve(privateKey, { size = BODY.length } = {}) {
  const manifest = u.buildManifest('1.4.0', [{ name: NAME, platform: 'linux-x64', sha256: sha(BODY), size }]);
  const routes = {
    [`/latest/download/${u.MANIFEST_NAME}`]: manifest,
    [`/latest/download/${u.SIGNATURE_NAME}`]: sign(null, Buffer.from(manifest), privateKey).toString('base64'),
    [`/download/v1.4.0/${NAME}`]: BODY,
  };
  const s = { requests: 0, hold: null };
  const server = http.createServer(async (req, res) => {
    s.requests++;
    await s.hold;
    const body = routes[req.url];
    if (!body) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(body);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  s.feed = u.loopbackFeed(`http://127.0.0.1:${server.address().port}`);
  s.close = () => new Promise((ok) => server.close(ok));
  return s;
}

// An updater of an AppImage install in a temp folder; it records notices, offers, installs and log lines.
function app(s, keys, extra = {}) {
  const home = tmp();
  const appImage = path.join(home, 'Pilot.AppImage');
  writeFileSync(appImage, 'old build');
  const seen = { notices: [], offers: 0, applied: [], installs: 0, logs: [] };
  const up = updater({
    current: '1.3.9', enabled: () => true, dir: path.join(home, 'updates'), feed: s.feed, keys, kind: 'appimage', platform: 'linux-x64',
    notify: (n) => seen.notices.push(n), offer: () => seen.offers++, apply: (res) => seen.applied.push(res), log: (line) => seen.logs.push(line),
    install: (file, kind) => { seen.installs++; return u.install(file, kind, { appImage }); },
    ...extra,
  });
  return { up, seen, appImage, home };
}

test('a found update: one notice and a tray offer; the click downloads, verifies, installs and restarts', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey);
  try {
    const { up, seen, appImage } = app(s, k.keys);
    const r = await up.check();
    assert.equal(r.status, 'available');
    assert.equal(up.version, '1.4.0');
    assert.equal(seen.offers, 1);
    assert.deepEqual(seen.notices, [{ key: 'update.available', vars: { version: '1.4.0' }, kind: 'claude', asked: false }]);
    // The next timed check finds the same version: no second notice.
    await up.check();
    assert.equal(seen.notices.length, 1);
    assert.equal(seen.offers, 1);
    const res = await up.run();
    assert.deepEqual(res, { action: 'restart', path: appImage });
    assert.deepEqual(readFileSync(appImage), BODY);
    assert.deepEqual(seen.applied, [res]);
    const steps = seen.notices.filter((n) => n.key === 'update.downloading').map((n) => n.vars.percent);
    assert.equal(steps.at(-1), 100);
    assert.deepEqual(seen.notices.filter((n) => n.key === 'update.downloading').map((n) => n.asked), steps.map((_, i) => i === 0));
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b));
    assert.equal(seen.notices.at(-1).key, 'update.installing');
    assert.deepEqual(seen.logs, []);
    // Asked, the same release tells the user again.
    await up.check({ asked: true });
    assert.deepEqual(seen.notices.at(-1), { key: 'update.available', vars: { version: '1.4.0' }, kind: 'claude', asked: true });
  } finally { await s.close(); }
});

test('a bad signature is refused: a timed check logs one line and shows nothing; nothing can be installed', async () => {
  const k = keyPair();
  const other = keyPair();
  const s = await serve(other.privateKey);
  try {
    const { up, seen, appImage } = app(s, k.keys);
    assert.equal(await up.check(), null);
    assert.equal(seen.logs.length, 1);
    assert.match(seen.logs[0], /^pilot: update check failed: .*not signed by the Pilot update key/);
    assert.deepEqual(seen.notices, []);
    assert.equal(up.version, null);
    assert.equal(await up.run(), null);
    assert.equal(seen.installs, 0);
    assert.equal(readFileSync(appImage, 'utf8'), 'old build');
    // Asked: the error in plain words, and the panel opens.
    await up.check({ asked: true });
    assert.equal(seen.notices.length, 1);
    assert.equal(seen.notices[0].key, 'update.checkFailed');
    assert.equal(seen.notices[0].asked, true);
    assert.match(seen.notices[0].vars.error, /not signed by the Pilot update key/);
  } finally { await s.close(); }
});

test('an offline feed: one log line, nothing shown; asked, the user reads the error', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey);
  await s.close();
  const { up, seen } = app(s, k.keys);
  assert.equal(await up.check(), null);
  assert.deepEqual(seen.notices, []);
  assert.match(seen.logs[0], /Could not reach the update server/);
  await up.check({ asked: true });
  assert.equal(seen.notices[0].key, 'update.checkFailed');
});

test('a download that does not match the signed manifest is never installed', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey, { size: BODY.length + 1 });
  try {
    const { up, seen, appImage, home } = app(s, k.keys);
    assert.equal((await up.check()).status, 'available');
    assert.equal(await up.run(), null);
    assert.equal(seen.installs, 0);
    assert.deepEqual(seen.applied, []);
    assert.equal(readFileSync(appImage, 'utf8'), 'old build');
    assert.deepEqual(readdirSync(path.join(home, 'updates')), []);
    assert.equal(seen.notices.at(-1).key, 'update.failed');
    assert.match(seen.notices.at(-1).vars.error, /stopped early/);
  } finally { await s.close(); }
});

test('the setting off makes no request; on, the timer checks', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey);
  try {
    let on = false;
    const { up, seen } = app(s, k.keys, { enabled: () => on, firstMs: 5, everyMs: 10 });
    up.start();
    await sleep(80);
    assert.equal(s.requests, 0);
    assert.deepEqual(seen.notices, []);
    on = true;
    for (let i = 0; i < 100 && !up.version; i++) await sleep(10);
    up.stop();
    assert.equal(up.version, '1.4.0');
    assert.ok(s.requests >= 2);
    // A setting value that is not exactly true is off.
    const before = s.requests;
    const off = app(s, k.keys, { enabled: () => 'true', firstMs: 5, everyMs: 10 });
    off.up.start();
    await sleep(50);
    off.up.stop();
    assert.equal(s.requests, before);
  } finally { await s.close(); }
});

test('a second check during a check starts no other request; a click during a check waits its turn', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey);
  try {
    const { up, seen } = app(s, k.keys);
    let release;
    s.hold = new Promise((ok) => { release = ok; });
    const first = up.check();
    assert.equal(up.busy, 'check');
    assert.equal(await up.check(), null);
    assert.deepEqual(seen.notices, []); // a timed second check is silent
    assert.equal(await up.check({ asked: true }), null);
    assert.deepEqual(seen.notices.map((n) => n.key), ['update.busy']);
    release();
    s.hold = null;
    assert.equal((await first).status, 'available');
    assert.equal(s.requests, 2); // the manifest and its signature, once
    assert.equal(up.busy, null);
    // During a download a check is refused too.
    s.hold = new Promise((ok) => { release = ok; });
    const run = up.run();
    assert.equal(up.busy, 'download');
    assert.equal(await up.check(), null);
    assert.equal(await up.run(), null);
    release();
    s.hold = null;
    assert.equal((await run).action, 'restart');
    assert.equal(seen.installs, 1);
  } finally { await s.close(); }
});

test('asked: "up to date"; an install with no matching build points to the release page once', async () => {
  const k = keyPair();
  const s = await serve(k.privateKey);
  try {
    const same = app(s, k.keys, { current: '1.4.0' });
    assert.equal((await same.up.check()).status, 'up_to_date');
    assert.deepEqual(same.seen.notices, []); // a timed check says nothing
    await same.up.check({ asked: true });
    assert.deepEqual(same.seen.notices, [{ key: 'update.upToDate', vars: {}, kind: 'action', asked: true }]);
    // A deb install (kind null): no tray item, one notice with the page.
    const deb = app(s, k.keys, { kind: null });
    assert.equal((await deb.up.check()).status, 'no_build');
    await deb.up.check();
    assert.equal(deb.up.version, null);
    assert.equal(deb.seen.offers, 0);
    assert.deepEqual(deb.seen.notices, [{ key: 'update.manual', vars: { version: '1.4.0', page: s.feed.page }, kind: 'claude', asked: false }]);
  } finally { await s.close(); }
});
