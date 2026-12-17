// Signed updates of the desktop app. Port of freefall src/freefall/update.py (MIT): the release manifest is signed with
// Ed25519 by a key that is not on GitHub (PILOT_UPDATE_KEY of deploy/release.sh on the build host), and this build carries the
// public key (src/update-keys.json). A hijacked release account alone cannot ship an update. Before an update is
// offered: the signature verifies, the manifest parses exactly, and its version is strictly newer (never a downgrade).
// A download keeps the file only when its size and sha256 match the signed manifest.
// A check sends one GET per file with two headers (Accept, User-Agent): no cookies, no auth, no machine or user id.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { spawn as spawnChild } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = 'pilot-update.json';
export const SIGNATURE_NAME = MANIFEST_NAME + '.sig';
export const KEYS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'update-keys.json');
// The platform ids of the manifest: process.platform and process.arch of the build.
export const PLATFORMS = ['linux-x64', 'win32-x64', 'darwin-arm64', 'darwin-x64'];
// The installer kind of each file, by its extension: the app takes the file of the kind it was installed from.
const KINDS = { AppImage: 'appimage', deb: 'deb', pacman: 'pacman', exe: 'nsis', zip: 'zip', dmg: 'dmg' };
const USER_AGENT = 'Pilot-update-check';
const TIMEOUT_MS = 10_000; // per request, and per read gap of a download
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
const MAX_FILE_BYTES = 2 * 1024 ** 3;
const MAX_REDIRECTS = 5;
const SEMVER = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TOP_KEYS = ['files', 'published', 'schema', 'version'];
// The Linux source install (deploy/update.sh) takes the git commit that the signed manifest names.
const COMMIT_KEYS = ['commit', ...TOP_KEYS];
const COMMIT = /^[0-9a-f]{40}$/;
const FILE_KEYS = ['name', 'platform', 'sha256', 'size'];

// A refusal or failure, in plain words for the user.
export class UpdateError extends Error {}

// Where releases come from and which hosts may answer (redirects included). GitHub releases: `latest/download` is the
// newest published release (no draft, no prerelease).
export function githubFeed(repo = 'jstadev/pilot') {
  const base = `https://github.com/${repo}/releases`;
  return {
    manifestUrl: `${base}/latest/download/${MANIFEST_NAME}`,
    fileUrl: (version, name) => `${base}/download/v${version}/${name}`,
    page: base,
    origins: new Set(['https://github.com', 'https://objects.githubusercontent.com', 'https://release-assets.githubusercontent.com']),
  };
}

// A feed on this machine (tests): http://127.0.0.1:PORT only.
export function loopbackFeed(base) {
  const u = new URL(base);
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !u.port) {
    throw new UpdateError('A test feed must be http://127.0.0.1:PORT.');
  }
  return {
    manifestUrl: `${u.origin}/latest/download/${MANIFEST_NAME}`,
    fileUrl: (version, name) => `${u.origin}/download/v${version}/${name}`,
    page: u.origin,
    origins: new Set([u.origin]),
  };
}

function checkUrl(feed, url) {
  const u = new URL(url);
  if (!feed.origins.has(u.origin) || u.username || u.password) {
    throw new UpdateError(`Refused a download from ${u.protocol}//${u.host}: updates come only from the Pilot releases over HTTPS.`);
  }
}

function networkWords(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'The update server did not answer in time. Check your connection and try again.';
  return 'Could not reach the update server. Check your connection and try again.';
}

// GET with redirects only to allowed origins. Returns the response of status 200.
async function get(feed, url, accept, signal) {
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    checkUrl(feed, url);
    let res;
    try {
      res = await fetch(url, { headers: { accept, 'user-agent': USER_AGENT }, redirect: 'manual', signal, credentials: 'omit' });
    } catch (err) { throw new UpdateError(networkWords(err)); }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const to = res.headers.get('location');
      if (!to) throw new UpdateError('The update server sent a redirect without a destination.');
      url = new URL(to, url).href;
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      if (res.status === 404) throw new UpdateError('No published release was found.');
      if (res.status === 403 || res.status === 429) throw new UpdateError('The update server is limiting requests right now. Try again in an hour.');
      throw new UpdateError(`The update server answered ${res.status}. Try again later.`);
    }
    return res;
  }
  throw new UpdateError('Too many redirects from the update server.');
}

// A small file, whole, with a hard size cap while it streams.
async function fetchBytes(feed, url, cap) {
  const res = await get(feed, url, 'application/octet-stream', AbortSignal.timeout(TIMEOUT_MS));
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > cap) { await res.body.cancel().catch(() => {}); throw new UpdateError('A file from the update server was larger than allowed, so it was refused.'); }
      parts.push(chunk);
    }
  } catch (err) { throw err instanceof UpdateError ? err : new UpdateError(networkWords(err)); }
  return Buffer.concat(parts);
}

export function parseVersion(text) {
  const m = typeof text === 'string' ? SEMVER.exec(text) : null;
  if (!m) throw new UpdateError(`${JSON.stringify(String(text).slice(0, 40))} is not a version like 1.2.3.`);
  return m.slice(1).map(Number);
}

const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

// The Ed25519 public keys of this build. Format: {"schema":1,"keys":[{"id":"2026-12","ed25519":"<base64 of 32 bytes>"}]}.
export function loadKeys(file = KEYS_FILE) {
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new UpdateError('The update key file of this build is damaged, so no update can be verified.');
  }
  if (data?.schema !== 1 || !Array.isArray(data.keys)) throw new UpdateError('The update key file of this build is damaged, so no update can be verified.');
  return data.keys.map((k) => {
    const raw = typeof k?.ed25519 === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(k.ed25519) ? Buffer.from(k.ed25519, 'base64') : null;
    if (raw?.length !== 32) throw new UpdateError('The update key file of this build has a key that is not an Ed25519 public key.');
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
  });
}

// The signature file is the base64 of the 64-byte Ed25519 signature over the exact manifest bytes.
export function verifySignature(manifest, signature, keys) {
  if (!keys.length) throw new UpdateError('This build has no update key, so no update can be verified.');
  const text = Buffer.from(signature).toString('latin1').replace(/\s+/g, '');
  const sig = /^[A-Za-z0-9+/]{86}==$/.test(text) ? Buffer.from(text, 'base64') : null;
  if (sig?.length !== 64) throw new UpdateError('The update signature is not readable, so the update was refused.');
  if (!keys.some((key) => verify(null, manifest, key, sig))) throw new UpdateError('The update is not signed by the Pilot update key, so it was refused.');
}

// Schema 1 exactly (deploy/release.sh writes it). Anything else is refused.
export function parseManifest(raw) {
  const bad = (what) => new UpdateError(`The update manifest is not valid (${what}), so the update was refused.`);
  let data;
  try { data = JSON.parse(Buffer.from(raw).toString('utf8')); } catch { throw bad('not JSON'); }
  const same = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).sort().join() === keys.join();
  if (!same(data, TOP_KEYS) && !same(data, COMMIT_KEYS)) throw bad('unexpected fields');
  if ('commit' in data && (typeof data.commit !== 'string' || !COMMIT.test(data.commit))) throw bad('commit');
  if (data.schema !== 1) throw bad('schema');
  if (typeof data.version !== 'string' || !SEMVER.test(data.version)) throw bad('version');
  if (typeof data.published !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(data.published)) throw bad('published');
  if (!Array.isArray(data.files) || !data.files.length || data.files.length > 32) throw bad('files');
  const names = new Set();
  for (const f of data.files) {
    if (!same(f, FILE_KEYS)) throw bad('file fields');
    if (typeof f.name !== 'string' || !FILE_NAME.test(f.name) || f.name.includes('..') || names.has(f.name) || !kindOf(f.name)) throw bad('file name');
    if (!PLATFORMS.includes(f.platform)) throw bad(`platform of ${f.name}`);
    if (typeof f.sha256 !== 'string' || !SHA256_HEX.test(f.sha256)) throw bad(`sha256 of ${f.name}`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0 || f.size > MAX_FILE_BYTES) throw bad(`size of ${f.name}`);
    names.add(f.name);
  }
  return data;
}

// The installer kind of a file name, or null.
export function kindOf(name) {
  const ext = /\.([A-Za-z]+)$/.exec(name)?.[1];
  return Object.hasOwn(KINDS, ext ?? '') ? KINDS[ext] : null;
}

// How this copy of the app was installed: the kind of file an update replaces it with.
export function installKind({ platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  // The NSIS install puts its uninstaller next to Pilot.exe; the portable zip has none and updates by hand.
  if (platform === 'win32') return existsSync(path.join(path.dirname(execPath), 'Uninstall Pilot.exe')) ? 'nsis' : null;
  if (platform === 'darwin') return 'zip';
  if (platform === 'linux' && env.APPIMAGE) return 'appimage';
  return null; // a deb or pacman install or the Windows zip: the user installs the new file from the release page
}

// One check: is a verified, newer release there for this platform and install kind?
// -> { status: 'available' | 'up_to_date' | 'no_key' | 'no_build', current, version?, file?, page }. Throws UpdateError.
export async function check({ current, platform = `${process.platform}-${process.arch}`, kind = installKind(), feed = githubFeed(), keys = loadKeys() } = {}) {
  const cur = parseVersion(current);
  const base = { current, page: feed.page };
  // Nothing can be verified, so nothing is asked.
  if (!keys.length) return { ...base, status: 'no_key' };
  const raw = await fetchBytes(feed, feed.manifestUrl, MAX_MANIFEST_BYTES);
  const sigUrl = feed.manifestUrl.slice(0, -MANIFEST_NAME.length) + SIGNATURE_NAME;
  const sig = await fetchBytes(feed, sigUrl, MAX_SIGNATURE_BYTES);
  verifySignature(raw, sig, keys); // before anything in it is trusted
  const m = parseManifest(raw);
  const version = parseVersion(m.version);
  if (newer(cur, version)) throw new UpdateError('The update would go back to an older version, so it was refused.');
  if (!newer(version, cur)) return { ...base, status: 'up_to_date', version: m.version };
  const file = m.files.find((f) => f.platform === platform && kindOf(f.name) === kind);
  if (!file) return { ...base, status: 'no_build', version: m.version };
  return { ...base, status: 'available', version: m.version, published: m.published, file: { ...file, url: feed.fileUrl(m.version, file.name) } };
}

// Stream the file of an `available` check into `dir` (made 0700). The signed size is a hard cap and the sha256 must
// match before the file gets its name; a failed download leaves no file. -> the path of the verified file.
export async function download(found, dir, { feed = githubFeed(), onProgress } = {}) {
  const f = found?.status === 'available' ? found.file : null;
  if (!f || !FILE_NAME.test(f.name) || !SHA256_HEX.test(f.sha256) || !Number.isSafeInteger(f.size) || f.url !== feed.fileUrl(found.version, f.name)) {
    throw new UpdateError('There is no verified update to download.');
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const final = path.join(dir, f.name);
  const part = path.join(dir, `.download-${randomBytes(6).toString('hex')}.part`);
  const ac = new AbortController();
  let timer;
  const idle = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(new DOMException('idle', 'TimeoutError')), TIMEOUT_MS); };
  const fh = await open(part, 'wx', 0o600);
  let ok = false;
  try {
    idle();
    const res = await get(feed, f.url, 'application/octet-stream', ac.signal);
    const hash = createHash('sha256');
    let got = 0;
    try {
      for await (const chunk of res.body) {
        idle();
        got += chunk.length;
        if (got > f.size) throw new UpdateError('The download was larger than the signed manifest says, so it was refused and deleted.');
        hash.update(chunk);
        await fh.write(chunk);
        onProgress?.(got, f.size);
      }
    } catch (err) { throw err instanceof UpdateError ? err : new UpdateError(networkWords(err)); }
    if (got !== f.size) throw new UpdateError('The download stopped early. Try again.');
    if (hash.digest('hex') !== f.sha256) throw new UpdateError('The download does not match the signed manifest (sha256), so it was refused and deleted.');
    await fh.close();
    await rename(part, final);
    ok = true;
    return final;
  } finally {
    clearTimeout(timer);
    if (!ok) { await fh.close().catch(() => {}); await rm(part, { force: true }); }
  }
}

// Install a verified download. AppImage: replace the running file in place (same folder, then an atomic rename); the
// app restarts into it. Windows: start the per-user NSIS installer silently; it closes the app, installs and starts it.
// Other kinds -> { action: 'reveal' }: the app shows the file, and the user opens it.
export async function install(file, kind, { appImage = process.env.APPIMAGE, spawn = spawnChild } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || kindOf(path.basename(file)) !== kind) throw new UpdateError('The update file does not fit this install.');
  if (kind === 'appimage') {
    if (typeof appImage !== 'string' || !path.isAbsolute(appImage) || !appImage.endsWith('.AppImage')) throw new UpdateError('This copy of Pilot is not an AppImage.');
    const tmp = path.join(path.dirname(appImage), `.${path.basename(appImage)}.${randomBytes(6).toString('hex')}.new`);
    try {
      await copyFile(file, tmp);
      await chmod(tmp, 0o755);
      await rename(tmp, appImage);
    } catch {
      await rm(tmp, { force: true });
      throw new UpdateError(`Pilot cannot write ${path.dirname(appImage)}, so the update was not installed. Your current version is unchanged.`);
    }
    return { action: 'restart', path: appImage };
  }
  if (kind === 'nsis') {
    // --updated and --force-run: the electron-builder NSIS flags of an update that starts the app again when it ends.
    const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { action: 'quit' };
  }
  return { action: 'reveal', path: file };
}

// The manifest of a release (deploy/release.sh): files = [{ name, platform, sha256, size }]. It passes parseManifest,
// so a release never ships a manifest that the app refuses.
export function buildManifest(version, files, published = new Date(), commit) {
  const text = JSON.stringify({ schema: 1, version, published: published.toISOString().replace(/\.\d{3}Z$/, 'Z'), ...(commit && { commit }), files }, null, 2) + '\n';
  parseManifest(Buffer.from(text));
  return text;
}

// The git commit of a signed release, for deploy/update.sh: the signature verifies with this build's key, then the
// manifest parses. Throws UpdateError when either fails or the manifest names no commit.
export function signedCommit(manifest, signature, keys = loadKeys()) {
  verifySignature(manifest, signature, keys);
  const m = parseManifest(manifest);
  if (!m.commit) throw new UpdateError('The signed update names no source commit, so the update was refused.');
  return m.commit;
}

// node src/update.js signed-commit <manifest> <signature>: prints the commit, or the reason and exit code 1.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, manifest, signature] = process.argv.slice(2);
  try {
    if (cmd !== 'signed-commit' || !manifest || !signature) throw new UpdateError('usage: update.js signed-commit <manifest> <signature>');
    const read = (f) => { const b = readFileSync(f); if (b.length > MAX_MANIFEST_BYTES) throw new UpdateError('A file from the update server was larger than allowed, so it was refused.'); return b; };
    process.stdout.write(signedCommit(read(manifest), read(signature)) + '\n');
  } catch (err) {
    process.stderr.write(`${err instanceof UpdateError ? err.message : 'The update files cannot be read, so the update was refused.'}\n`);
    process.exitCode = 1;
  }
}
