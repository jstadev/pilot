// The native agent binaries (Claude Code, Codex) come on first use, not inside the installer: each is 70 to 120 MB
// compressed and a user needs only one. The exact version and sha512 come from package-lock.json; the source is the npm
// registry tarball of the platform package. Like the speech models (src/speech/models.js): a .part file, the integrity
// check before the unpack, an atomic rename and one download per binary at a time. A dev tree uses node_modules.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = { claude: 'Claude', codex: 'ChatGPT' };
// Larger than any agent tarball; a bigger response is not the pinned file.
const MAX_BYTES = 600e6;

// progress events: { provider, received, total, status: 'downloading' | 'installing' | 'ready' }.
export const downloads = new EventEmitter();

const libc = () => process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? 'musl' : 'glibc';

// The platform package of each agent and the path of its binary inside the package.
export function target(provider, { platform = process.platform, arch = process.arch, libc: c = libc() } = {}) {
  const exe = platform === 'win32' ? '.exe' : '';
  if (provider === 'claude') {
    return { pkg: `@anthropic-ai/claude-agent-sdk-${platform}-${arch}${platform === 'linux' && c === 'musl' ? '-musl' : ''}`, bin: 'claude' + exe };
  }
  if (provider === 'codex') {
    // Codex ships static musl builds for Linux, so one package serves glibc and musl.
    const triple = { 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
      'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin',
      'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc' }[`${platform}-${arch}`];
    if (!triple) throw new Error(`ChatGPT has no agent for ${platform} ${arch}.`);
    return { pkg: `@openai/codex-${platform}-${arch}`, bin: `vendor/${triple}/bin/codex${exe}` };
  }
  throw new Error('Unknown agent provider.');
}

// The pinned version, tarball and sha512 of a package in the lock file.
export function pin(pkg, lockFile = path.join(ROOT, 'package-lock.json')) {
  const entry = JSON.parse(readFileSync(lockFile, 'utf8')).packages?.[`node_modules/${pkg}`];
  if (!entry?.resolved || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity ?? '')) throw new Error(`${pkg} has no pinned version in package-lock.json.`);
  return { version: entry.version, resolved: entry.resolved, integrity: entry.integrity };
}

// The binary in node_modules of a dev tree, or null.
function devBinary(pkg, bin) {
  try {
    const file = path.join(path.dirname(createRequire(path.join(ROOT, 'package.json')).resolve(`${pkg}/package.json`)), bin);
    return existsSync(file) ? file : null;
  } catch { return null; }
}

const pending = new Map(); // install folder -> promise of the binary path
// The state folder of this instance (createAgent sets it), so a sign-in finds the same binaries as the agent.
let home = path.join(os.homedir(), '.local/state/pilot');
export const useStateDir = (dir) => { home = dir; };

// stateDir: the agents go to <stateDir>/agents/<package>@<version>/. registry: the npm registry origin (tests use a local
// one). dev false: ignore node_modules. lockFile, platform, arch, libc: for tests.
export function agentBinaries({ stateDir = home, registry, lockFile, dev = true, ...where } = {}) {
  const known = new Map();
  function locate(provider) {
    if (known.has(provider)) return known.get(provider);
    const { pkg, bin } = target(provider, where);
    const p = pin(pkg, lockFile);
    const dir = path.join(stateDir, 'agents', `${pkg}@${p.version}`);
    known.set(provider, { ...p, pkg, bin, dir, file: path.join(dir, bin) });
    return known.get(provider);
  }
  // The binary path when it is on this computer, else null. Sync, so a provider can start at once.
  function find(provider) {
    const t = locate(provider);
    return (dev && devBinary(t.pkg, t.bin)) || (existsSync(t.file) ? t.file : null);
  }
  function ensure(provider) {
    const found = find(provider);
    if (found) return Promise.resolve(found);
    const t = locate(provider);
    if (!pending.has(t.dir)) pending.set(t.dir, install(provider, t).finally(() => pending.delete(t.dir)));
    return pending.get(t.dir);
  }
  async function install(provider, t) {
    const name = NAMES[provider], part = t.dir + '.part';
    const report = (received, total, status) => downloads.emit('progress', { provider, received, total, status });
    const failed = `The ${name} agent did not download. Check your connection and try again.`;
    await mkdir(path.dirname(t.dir), { recursive: true, mode: 0o700 });
    try {
      const url = registry ? new URL(new URL(t.resolved).pathname, registry).href : t.resolved;
      let res;
      try { res = await fetch(url, { signal: AbortSignal.timeout(30 * 60000) }); } catch { throw new Error(failed); }
      if (!res.ok) { await res.body?.cancel(); throw new Error(failed); }
      const total = Number(res.headers.get('content-length')) || 0;
      const hash = createHash('sha512');
      let received = 0, last = 0;
      report(0, total, 'downloading');
      await pipeline(res.body, async function* (chunks) {
        for await (const bytes of chunks) {
          received += bytes.length;
          if (received > MAX_BYTES) throw new Error(`The ${name} agent download is larger than expected. Try again.`);
          hash.update(bytes);
          yield bytes;
          if (Date.now() - last >= 100) { report(received, total, 'downloading'); last = Date.now(); }
        }
      }, createWriteStream(part, { mode: 0o600 })).catch((e) => { throw e.message.startsWith(`The ${name}`) ? e : new Error(failed); });
      if (`sha512-${hash.digest('base64')}` !== t.integrity) throw new Error(`The ${name} agent download failed its integrity check. Try again.`);
      report(received, total || received, 'installing');
      const temp = await mkdtemp(t.dir + '.install-');
      try {
        // npm tarballs hold one folder, "package/".
        await promisify(execFile)('tar', ['-xzf', part, '--no-same-owner', '--strip-components=1', '-C', temp], { windowsHide: true });
        if (!existsSync(path.join(temp, t.bin))) throw new Error(`The ${name} agent package has no binary. Try again.`);
        await chmod(temp, 0o700);
        await rm(t.dir, { recursive: true, force: true });
        await rename(temp, t.dir);
      } finally { await rm(temp, { recursive: true, force: true }); }
      report(received, total || received, 'ready');
      return t.file;
    } finally { await rm(part, { force: true }); }
  }
  return { find, ensure, locate };
}
