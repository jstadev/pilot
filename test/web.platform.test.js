// Headless tests for the portable parts of src/web.js: browser lookup and arguments per OS, and a real round trip of the
// Windows and macOS start path (no systemd-run, window placed by CDP) with the host's Chrome, run headless.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { findBrowser, browserArgs, startError, Web } from '../src/web.js';

// A port no one listens on now: suites that run at the same time never share a CDP port.
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function freePorts() {
  const user = await freePort();
  let own = await freePort();
  while (own === user) own = await freePort();
  return { user, own };
}

test('findBrowser: Chrome, then Edge, then Chromium per OS; a clear error when none is installed', () => {
  const env = { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\p\\AppData\\Local', HOME: '/Users/p' };
  const only = (...files) => (f) => files.includes(f);
  assert.equal(findBrowser({ os: 'win32', env, exists: only('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') }),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(findBrowser({ os: 'win32', env, exists: only('C:\\Users\\p\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') }), 'C:\\Users\\p\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
  assert.equal(findBrowser({ os: 'darwin', env, exists: only('/Users/p/Applications/Chromium.app/Contents/MacOS/Chromium') }),
    '/Users/p/Applications/Chromium.app/Contents/MacOS/Chromium');
  assert.equal(findBrowser({ os: 'darwin', env, exists: () => true }), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(findBrowser({ os: 'linux', env, exists: only('/usr/bin/chromium') }), '/usr/bin/chromium');
  for (const o of ['win32', 'darwin', 'linux']) assert.throws(() => findBrowser({ os: o, env: {}, exists: () => false }), /No Chrome, Edge or Chromium is installed/);
});

test('browserArgs: Wayland on Linux, a headless own browser on Windows and macOS', () => {
  const a = (o, d) => browserArgs({ os: o, desktop: d, profile: '/p', port: 9501 });
  assert.ok(a('linux', 'own').includes('--ozone-platform=wayland'));
  assert.ok(!a('linux', 'own').includes('--headless=new'));
  assert.ok(a('win32', 'own').includes('--headless=new'));
  assert.ok(!a('win32', 'user').includes('--headless=new'));
  assert.ok(!a('darwin', 'user').includes('--ozone-platform=wayland'));
  for (const x of [a('win32', 'user'), a('darwin', 'own')]) {
    assert.ok(x.includes('--user-data-dir=/p') && x.includes('--remote-debugging-port=9501') && x.includes('--remote-debugging-address=127.0.0.1'));
    assert.equal(x.at(-1), 'about:blank');
  }
});

// Each Chrome of a test has its profile in the test's own new folder: stop every process whose arguments name it.
// The user's browser is started detached (it outlives Pilot), so closing the Web object leaves it running.
function stopBrowsers(dir) {
  for (const line of execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (m && m[2].includes(`--user-data-dir=${dir}${path.sep}`)) try { process.kill(Number(m[1])); } catch { /* gone */ }
  }
}

const chrome = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((f) => fs.existsSync(f));

test('real round trip: the macOS and Windows path starts the browser, places the user window by CDP and reads a page', { skip: !chrome && 'no Chrome on this host', timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-webplat-'));
  // A headless host has no screen and can run tests as root: a wrapper runs the "user" browser headless too (and without the
  // sandbox, which Chrome refuses for root). The code path is the one of macOS.
  const wrap = path.join(dir, 'chrome');
  fs.writeFileSync(wrap, `#!/bin/sh\nexec ${chrome} --headless=new --no-sandbox --window-size=600,400 "$@"\n`, { mode: 0o700 });
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end('<title>Pilot Ελληνικά</title><button>OK</button>'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const desk = { active: async () => 1, userPos: async () => ({ x: 0, y: 0 }), giveBack: async () => {}, emit: () => {} };
  const web = new Web({ desk, os: 'darwin', browser: wrap, dataDir: path.join(dir, 'data'), ports: await freePorts() });
  const pids = [];
  try {
    for (const d of ['own', 'user']) {
      const snap = await web.open(d, url);
      assert.match(snap, /^Title: Pilot Ελληνικά\nURL: http:\/\/127\.0\.0\.1:\d+\/\n\n- button "OK"/m, d);
      pids.push(web.b[d].pid);
      assert.equal(fs.statSync(path.join(dir, 'data', d === 'user' ? 'chrome-user' : 'chrome')).mode & 0o777, 0o700);
    }
    // The user's window sits on the right half of the screen the browser reports.
    const page = web.b.user.page;
    const s = await page.context().newCDPSession(page);
    const { windowId } = await s.send('Browser.getWindowForTarget');
    const { bounds } = await s.send('Browser.getWindowBounds', { windowId });
    const a = await page.evaluate(() => ({ x: screen.availLeft ?? 0, w: screen.availWidth, h: screen.availHeight }));
    assert.equal(bounds.left, a.x + Math.round(a.w / 2));
    assert.equal(bounds.width, a.w - Math.round(a.w / 2));
    assert.equal(bounds.height, a.h);
  } finally {
    await web.close();
    for (const p of pids) try { process.kill(p); } catch { /* gone */ }
    stopBrowsers(dir);
    server.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findBrowser on Linux takes the real binary before the scripts that add the user\'s flags; every browser runs without extensions', () => {
  const only = (...f) => (p) => f.includes(p);
  assert.equal(findBrowser({ os: 'linux', exists: only('/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome') }), '/opt/google/chrome/chrome');
  assert.equal(findBrowser({ os: 'linux', exists: only('/usr/bin/chromium', '/usr/lib/chromium/chromium') }), '/usr/lib/chromium/chromium');
  assert.equal(findBrowser({ os: 'linux', exists: only('/usr/bin/google-chrome-stable') }), '/usr/bin/google-chrome-stable');
  for (const o of ['linux', 'win32', 'darwin']) for (const d of ['own', 'user']) {
    const a = browserArgs({ os: o, desktop: d, profile: '/p', port: 9501 });
    assert.ok(a.includes('--disable-extensions') && a.includes('--user-data-dir=/p'), `${o} ${d}`);
    assert.ok(!a.some((x) => /load-extension/.test(x)));
  }
});

test('startError names the real reason of a failed browser start', () => {
  assert.equal(startError('own', '/opt/google/chrome/chrome', { error: 'ENOENT' }), 'Your own browser did not start: chrome is not installed.');
  assert.equal(startError('user', '/x/chrome', { error: 'EACCES' }), 'The browser on the user screen did not start: chrome cannot run (EACCES).');
  assert.equal(startError('user', '/x/chrome', { code: 21, signal: null }), 'The browser on the user screen did not start: chrome ended with exit code 21.');
  assert.equal(startError('own', '/x/chrome', { code: null, signal: 'SIGSEGV' }), 'Your own browser did not start: chrome ended with signal SIGSEGV.');
  assert.match(startError('own', '/x/chrome', { code: 0 }), /a browser with that profile runs already/);
  assert.match(startError('own', '/x/chrome', { timeout: true }), /within 10 s/);
});

test('Linux start: a failed systemd-run starts the browser directly; when both fail the error gives the reason', async () => {
  const calls = [];
  const fakeSpawn = (result) => (cmd, argv, opts) => {
    calls.push([cmd, argv.at(0), opts.env?.XDG_RUNTIME_DIR, opts.stdio, opts.detached]);
    const child = new EventEmitter();
    child.unref = () => {};
    setTimeout(() => (result[cmd].error ? child.emit('error', Object.assign(new Error('x'), { code: result[cmd].error })) : child.emit('exit', result[cmd].code, null)), 5);
    return child;
  };
  const desk = { env: () => ({ PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000' }), exec: async () => { throw new Error('no systemd'); }, check() {},
    active: async () => null, userPos: async () => null, emit() {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-webstart-'));
  try {
    const web = new Web({ desk, os: 'linux', browser: '/opt/google/chrome/chrome', dataDir: dir, ports: await freePorts(),
      spawn: fakeSpawn({ 'systemd-run': { code: 1 }, '/opt/google/chrome/chrome': { error: 'ENOENT' } }) });
    const t0 = Date.now();
    await assert.rejects(web.connect('user'), { message: 'The browser on the user screen did not start: chrome is not installed.' });
    assert.ok(Date.now() - t0 < 3000, 'no 10 s wait');
    assert.deepEqual(calls, [['systemd-run', '--user', '/run/user/1000', 'ignore', true], ['/opt/google/chrome/chrome', `--user-data-dir=${path.join(dir, 'chrome-user')}`, '/run/user/1000', 'ignore', true]]);
    // Bad input: an unknown desktop starts nothing.
    calls.length = 0;
    await assert.rejects(web.get('desk'), /Unknown desktop/);
    assert.deepEqual(calls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Real round trip of bug 2 and 4 on a headless host: systemd-run cannot reach a user manager (no bus in that runtime dir), so
// Pilot starts the real Chrome directly; with no Hyprland the window is placed by CDP and no error is logged.
test('real round trip: Linux without a user manager or Hyprland starts Chrome directly and places it by CDP', { skip: (!fs.existsSync('/opt/google/chrome/chrome') && 'no Chrome binary') || (!fs.existsSync('/usr/bin/systemd-run') && 'no systemd-run'), timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-weblinux-'));
  const exe = findBrowser({ os: 'linux' });
  assert.equal(exe, '/opt/google/chrome/chrome');
  // A headless host has no screen and can run as root: the wrapper drops the Wayland flag, runs headless without the sandbox,
  // and records the arguments Pilot gave.
  const wrap = path.join(dir, 'chrome'), argsFile = path.join(dir, 'args.txt');
  fs.writeFileSync(wrap, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsFile}\nfor a; do shift; case "$a" in --ozone-platform=*) ;; *) set -- "$@" "$a";; esac; done\nexec ${exe} --headless=new --no-sandbox --window-size=600,400 "$@"\n`, { mode: 0o700 });
  const errors = [];
  const env = { PATH: process.env.PATH, HOME: dir, XDG_RUNTIME_DIR: path.join(dir, 'no-runtime') };
  const desk = { env: () => ({ ...env }), exec: async () => { throw new Error('no systemd'); }, check() {}, active: async () => null,
    userPos: async () => null, giveBack: async () => {}, emit: (ev, m) => errors.push([ev, m]) };
  const web = new Web({ desk, os: 'linux', browser: wrap, dataDir: path.join(dir, 'data'), ports: await freePorts() });
  let pid = null;
  try {
    const t0 = Date.now();
    const snap = await web.open('user', 'data:text/html,<title>Pilot linux</title><button>OK</button>');
    const ms = Date.now() - t0;
    pid = web.b.user.pid;
    assert.match(snap, /^Title: Pilot linux/m);
    assert.deepEqual(errors, []);
    assert.ok(fs.readFileSync(argsFile, 'utf8').split('\n').includes('--disable-extensions'));
    const page = web.b.user.page, s = await page.context().newCDPSession(page);
    const { windowId } = await s.send('Browser.getWindowForTarget');
    const { bounds } = await s.send('Browser.getWindowBounds', { windowId });
    const a = await page.evaluate(() => ({ x: screen.availLeft ?? 0, w: screen.availWidth }));
    assert.equal(bounds.left, a.x + Math.round(a.w / 2));
    console.log(`# Linux direct start after a failed systemd-run, open and place: ${ms} ms`);
  } finally {
    await web.close();
    if (pid) try { process.kill(pid); } catch { /* gone */ }
    stopBrowsers(dir);
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
