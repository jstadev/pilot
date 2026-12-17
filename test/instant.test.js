// Instant commands (src/instant.js): the grammar, the key maps per OS, repeat, installed apps, the safety rules and the
// daemon's agent route.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fold, match, shortcut, spokenCombo, siteUrl, appDirs, installedApps, findApp, createInstant, REPEAT_MS } from '../src/instant.js';
import { createDaemon, isStop } from '../src/main.js';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-instant-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// Phrase -> what runs on Linux: [tool, the main input].
const MATCHED = [
  ['scroll down', 'scroll', 'down 5'], ['Scroll up.', 'scroll', 'up 5'], ['scroll down a little', 'scroll', 'down 2'],
  ['scroll up a lot', 'scroll', 'up 15'], ['go down a bit', 'scroll', 'down 2'], ['please scroll down', 'scroll', 'down 5'],
  ['Κάτω', 'scroll', 'down 5'], ['πιο κάτω', 'scroll', 'down 5'], ['Κατέβα λίγο.', 'scroll', 'down 2'], ['ανέβα', 'scroll', 'up 5'],
  ['πιο πάνω', 'scroll', 'up 5'], ['λίγο πιο πάνω', 'scroll', 'up 2'], ['κύλισε κάτω πολύ', 'scroll', 'down 15'],
  ['scroll to the top', 'key', 'ctrl+home'], ['go to the bottom', 'key', 'ctrl+end'], ['Πήγαινε στην αρχή', 'key', 'ctrl+home'],
  ['στο τέλος της σελίδας', 'key', 'ctrl+end'], ['page down', 'key', 'pagedown'], ['page up', 'key', 'pageup'],
  ['next tab', 'key', 'ctrl+tab'], ['go to the previous tab', 'key', 'ctrl+shift+tab'], ['Επόμενη καρτέλα', 'key', 'ctrl+tab'],
  ['προηγούμενη καρτέλα', 'key', 'ctrl+shift+tab'], ['new tab', 'key', 'ctrl+t'], ['open a new tab', 'key', 'ctrl+t'],
  ['άνοιξε νέα καρτέλα', 'key', 'ctrl+t'], ['close this tab', 'key', 'ctrl+w'], ['κλείσε την καρτέλα', 'key', 'ctrl+w'],
  ['go back', 'key', 'alt+left'], ['Back!', 'key', 'alt+left'], ['πίσω', 'key', 'alt+left'], ['go forward', 'key', 'alt+right'],
  ['πήγαινε μπροστά', 'key', 'alt+right'], ['reload', 'key', 'ctrl+r'], ['refresh the page', 'key', 'ctrl+r'],
  ['ανανέωσε τη σελίδα', 'key', 'ctrl+r'], ['zoom in', 'key', 'ctrl+equal'], ['zoom out', 'key', 'ctrl+minus'],
  ['reset zoom', 'key', 'ctrl+0'], ['μεγέθυνση', 'key', 'ctrl+equal'], ['σμίκρυνση', 'key', 'ctrl+minus'],
  ['copy', 'key', 'ctrl+c'], ['Copy that.', 'key', 'ctrl+c'], ['αντέγραψέ το', 'key', 'ctrl+c'], ['paste', 'key', 'ctrl+v'],
  ['επικόλληση', 'key', 'ctrl+v'], ['cut', 'key', 'ctrl+x'], ['αποκοπή', 'key', 'ctrl+x'], ['undo', 'key', 'ctrl+z'],
  ['αναίρεση', 'key', 'ctrl+z'], ['redo', 'key', 'ctrl+shift+z'], ['select all', 'key', 'ctrl+a'], ['επιλογή όλων', 'key', 'ctrl+a'],
  ['press control T', 'key', 'ctrl+t'], ['press ctrl+shift+t', 'key', 'ctrl+shift+t'], ['Πάτα enter', 'key', 'enter'],
  ['πάτησε escape', 'key', 'esc'], ['press the tab key', 'key', 'tab'], ['hit F5', 'key', 'f5'], ['press alt plus F4', 'key', 'alt+f4'],
  ['press page down', 'key', 'pagedown'], ['πάτα το πάνω βελάκι', 'key', 'up'], ['press command shift t', 'key', 'ctrl+shift+t'],
  ['type hello world', 'type_text', 'hello world'], ['Type Thanks.', 'type_text', 'Thanks'],
  ['γράψε καλημέρα', 'type_text', 'καλημέρα'], ['type "see you at five, Nikos"', 'type_text', 'see you at five, Nikos'],
  ['Γράψε «γεια σου, τι κάνεις»', 'type_text', 'γεια σου, τι κάνεις'],
  ['open youtube.com', 'web_open', 'https://youtube.com/'], ['go to github dot com', 'web_open', 'https://github.com/'],
  ['άνοιξε το skroutz.gr', 'web_open', 'https://skroutz.gr/'], ['visit bbc.co.uk', 'web_open', 'https://bbc.co.uk/'],
  ['go to youtube', 'web_open', 'https://www.youtube.com/'], ['πήγαινε στο github', 'web_open', 'https://github.com/'],
  ['open Amazon.com.', 'web_open', 'https://amazon.com/'],
];
// Each must go to the agent.
const FALL_THROUGH = [
  'what is the weather today', 'what time is it?', 'Τι ώρα είναι;', 'open the email from Nikos', 'open the files',
  'scroll down and click the first link', 'type a reply to Anna', 'type hello and press enter', 'γράψε ένα email στον Νίκο',
  'γράψε μου ένα ποίημα', 'can you scroll down to the comments', 'go back to the inbox', 'find Jev on this page',
  'close the window', 'open my documents folder and find the invoice', 'κλείσε το παράθυρο', 'βρες μου πτήσεις για Λονδίνο',
  'πήγαινε στο τελευταίο email', 'zoom in on the map', 'press the red button', 'hit the road', 'press control control t',
  'copy the link of this page', 'paste it into the chat', 'undo the last two changes', 'select all the photos',
  'next', 'more', 'again', 'ξανά', 'open', 'type', 'press', 'go to settings', 'open notes.md', 'open budget.csv',
  'reload the extension', 'new tab with the weather', 'stop', 'scroll down 3 pages and summarize', 'hello',
];

const show = (step) => step.tool === 'scroll' ? `${step.input.direction} ${step.input.amount}` : step.tool === 'key' ? step.input.combo
  : step.tool === 'type_text' ? step.input.text : step.input.url;

test(`${MATCHED.length} phrases match whole, in Greek and English`, () => {
  assert.ok(MATCHED.length >= 60);
  for (const [phrase, tool, want] of MATCHED) {
    const step = match(phrase, { os: 'linux' });
    assert.ok(step?.tool, `no match: ${phrase}`);
    assert.deepEqual([step.tool, show(step), step.input.desktop], [tool, want, 'user'], phrase);
  }
});

test(`${FALL_THROUGH.length} phrases go to the agent`, () => {
  assert.ok(FALL_THROUGH.length >= 30);
  for (const phrase of FALL_THROUGH) {
    const m = match(phrase, { os: 'linux' });
    // "again" and "more" are a repeat (runs only after an instant command); "open the files" asks for an installed app.
    assert.ok(m === null || m.repeat || (m.app && !m.site), `${phrase} -> ${JSON.stringify(m)}`);
  }
  for (const phrase of ['again', 'more', 'ξανά']) assert.deepEqual(match(phrase), { repeat: 1 });
  assert.deepEqual(match('a little more'), { repeat: 0.5 });
  assert.deepEqual(match('λίγο ακόμα'), { repeat: 0.5 });
  assert.deepEqual(match('open firefox'), { app: 'firefox', site: null });
  assert.equal(match('άνοιξε το YouTube').site.input.url, 'https://www.youtube.com/');
});

test('key combos map per OS: Ctrl on Linux and Windows, Cmd on macOS', () => {
  const table = {
    copy: ['ctrl+c', 'ctrl+c', 'cmd+c'], paste: ['ctrl+v', 'ctrl+v', 'cmd+v'], undo: ['ctrl+z', 'ctrl+z', 'cmd+z'],
    redo: ['ctrl+shift+z', 'ctrl+y', 'cmd+shift+z'], selectAll: ['ctrl+a', 'ctrl+a', 'cmd+a'], newTab: ['ctrl+t', 'ctrl+t', 'cmd+t'],
    closeTab: ['ctrl+w', 'ctrl+w', 'cmd+w'], back: ['alt+left', 'alt+left', 'cmd+left'], forward: ['alt+right', 'alt+right', 'cmd+right'],
    reload: ['ctrl+r', 'ctrl+r', 'cmd+r'], top: ['ctrl+home', 'ctrl+home', 'cmd+up'], bottom: ['ctrl+end', 'ctrl+end', 'cmd+down'],
    nextTab: ['ctrl+tab', 'ctrl+tab', 'ctrl+tab'], zoomIn: ['ctrl+equal', 'ctrl+equal', 'cmd+equal'],
  };
  for (const [name, combos] of Object.entries(table)) {
    assert.deepEqual(['linux', 'win32', 'darwin'].map((o) => shortcut(name, o).combo), combos, name);
  }
  assert.equal(match('copy', { os: 'darwin' }).input.combo, 'cmd+c');
  assert.equal(match('redo', { os: 'win32' }).input.combo, 'ctrl+y');
  assert.equal(match('αναίρεση', { os: 'darwin' }).input.combo, 'cmd+z');
  assert.equal(match('go back', { os: 'darwin' }).input.combo, 'cmd+left');
  // Spoken "command" is Cmd on macOS and Ctrl elsewhere; "control" stays Ctrl.
  assert.equal(spokenCombo('command t', 'darwin'), 'cmd+t');
  assert.equal(spokenCombo('command t', 'win32'), 'ctrl+t');
  assert.equal(spokenCombo('control c', 'darwin'), 'ctrl+c');
  assert.equal(spokenCombo('windows d', 'linux'), 'super+d');
  // Each combo passes the key check of the desk of its OS; a key that desk cannot press goes to the agent.
  for (const o of ['linux', 'win32', 'darwin']) assert.equal(match('press ctrl shift t', { os: o })?.tool, 'key', o);
  // nutKeys has equal and minus: zoom works on the native desks too.
  assert.equal(match('zoom in', { os: 'win32' })?.input.combo, 'ctrl+equal');
  assert.equal(match('zoom in', { os: 'darwin' })?.input.combo, 'cmd+equal');
  for (const bad of ['ctrl', 'ctrl shift', 'control t t', 'ctrl ctrl t', 'super alt ctrl shift t', 'f13', 'ctrl ü', 'κ']) {
    assert.equal(spokenCombo(bad, 'linux'), null, bad);
  }
});

test('sites: a known name or a word with a real TLD; files and fake TLDs are no site', () => {
  assert.equal(siteUrl('example.org'), 'https://example.org/');
  assert.equal(siteUrl('news dot ycombinator dot com'), 'https://news.ycombinator.com/');
  assert.equal(siteUrl('καιρος τελεια gr'), null);
  for (const no of ['notes.md', 'main.py', 'photo.jpg', 'thing.notatld', 'a..com', '-x.com', 'localhost', '127.0.0.1', 'x.com/path']) {
    assert.equal(siteUrl(no), null, no);
  }
});

test('bad input never matches and never throws', () => {
  for (const bad of [null, undefined, 5, {}, [], '', '   ', '...', '?', 'scroll down\nrm -rf ~', 'copy\0', 'x'.repeat(501),
    'type ' + 'a'.repeat(600), 'type \u0007bell', 'press ' + 'ctrl '.repeat(50) + 't']) {
    assert.doesNotThrow(() => match(bad));
    const m = match(bad);
    assert.ok(m === null, JSON.stringify(bad)?.slice(0, 40));
  }
});

test('language packs: what the Greek and English grammar does not know runs in the language of the part', async () => {
  const on = (text, lang, system = 'linux') => {
    const m = match(text, { os: system, lang });
    return m && (m.tool ? [m.tool, m.input.combo ?? m.input.direction ?? m.input.text ?? m.input.url, m.input.amount].filter((x) => x !== undefined) : m);
  };
  assert.deepEqual(on('descends un peu', 'fr'), ['scroll', 'down', 2]);
  assert.deepEqual(on('Copie ça.', 'fr'), ['key', 'ctrl+c']);
  assert.deepEqual(on('Copie ça.', 'fr', 'darwin'), ['key', 'cmd+c']);
  assert.deepEqual(on('appuie sur contrôle maj t', 'fr'), ['key', 'ctrl+shift+t']);
  assert.deepEqual(on('écris Bonjour Anne', 'fr'), ['type_text', 'Bonjour Anne']);
  assert.deepEqual(on('va sur youtube.com', 'fr'), ['web_open', 'https://youtube.com/']);
  assert.deepEqual(on('ouvre firefox', 'fr'), { app: 'firefox', site: null });
  assert.deepEqual(on('复制', 'zh'), ['key', 'ctrl+c']);
  assert.deepEqual(on("YouTube'a git", 'tr'), ['web_open', 'https://www.youtube.com/']);
  assert.deepEqual(on('크롬을 열어', 'ko'), { app: fold('크롬'), site: null }); // the app list is folded the same way
  assert.deepEqual(on('encore', 'fr'), { repeat: 1 });
  // mix is Greek and English: the en pack adds phrases the grammar does not have.
  assert.deepEqual(on('a tiny bit more', 'mix'), { repeat: 0.5 });
  // The grammar runs first in every language; a pack of another language does not match.
  assert.deepEqual(on('scroll down', 'fr'), ['scroll', 'down', 5]);
  assert.equal(on('descends un peu', 'mix'), null);
  assert.equal(on('复制', 'en'), null);
  // A task, a question, an unknown language and the prototype names go to the agent.
  for (const [text, lang] of [['ouvre le mail de Anne et réponds', 'fr'], ['copie ça ?', 'fr'], ['descends', 'xx'], ['descends', '__proto__'],
    ['descends', 5], ['va sur constructor', 'fr'], ['ouvre constructor', 'en'], ['écris \u0007', 'fr']]) assert.equal(match(text, { os: 'linux', lang }), null, text);
  // handle(): the language the speech engine reports wins; else the setting; a bad code is the setting.
  let setting = 'fr';
  const desk = fakeDesk(), inst = createInstant({ desk, apps: () => [], lang: () => setting });
  assert.equal(inst.handle('descends'), true);
  assert.equal(inst.handle('descends', 'en'), false);
  assert.equal(inst.handle('复制', 'zh'), true);
  assert.equal(inst.handle('descends', 'xx'), true);
  setting = 'mix';
  assert.equal(inst.handle('descends'), false);
  await inst.idle();
  assert.deepEqual(desk.calls, [['scroll', 'user', 'down', 5], ['key', 'user', 'ctrl+c'], ['scroll', 'user', 'down', 5]]);
  // Stop words of every language stop the agent (src/main.js isStop); a longer phrase does not.
  for (const w of ['stop', 'Para.', 'Arrête !', 'halt', 'стоп', '停', 'توقف', 'pilot stop', 'stop stop']) assert.ok(isStop(w), w);
  for (const w of ['stop the music', 'para mañana', '', 'x'.repeat(200)]) assert.ok(!isStop(w), w);
});

function fakeDesk(system = 'linux') {
  const calls = [];
  const rec = (name) => async (...a) => { calls.push([name, ...a]); };
  return { os: system, calls, key: rec('key'), scroll: rec('scroll'), type: rec('type'), launch: rec('launch') };
}

test('repeat: "again" and "a little more" repeat the last instant command; a message to the agent or 60 s end it', async () => {
  let clock = 1000;
  const desk = fakeDesk(), actions = [];
  const inst = createInstant({ desk, onAction: (a) => actions.push(a.label), apps: async () => [], now: () => clock });
  assert.equal(await inst.handle('again'), false);
  assert.equal(await inst.handle('scroll down'), true);
  assert.equal(await inst.handle('again'), true);
  assert.equal(await inst.handle('λίγο ακόμα'), true);
  assert.equal(await inst.handle('ξανά'), true);
  await inst.idle();
  assert.deepEqual(desk.calls, [['scroll', 'user', 'down', 5], ['scroll', 'user', 'down', 5], ['scroll', 'user', 'down', 3], ['scroll', 'user', 'down', 5]]);
  assert.deepEqual(actions, Array(4).fill('Scroll down on your screen'));
  clock += REPEAT_MS + 1;
  assert.equal(await inst.handle('again'), false);
  assert.equal(await inst.handle('zoom in'), true);
  assert.equal(await inst.handle('what is this'), false);
  assert.equal(await inst.handle('more'), false);
  await inst.idle();
  assert.deepEqual(desk.calls.at(-1), ['key', 'user', 'ctrl+equal']);
  assert.equal(desk.calls.length, 5);
});

test('the safety rules: a denied step goes to the agent and runs nothing', async () => {
  const desk = fakeDesk();
  const apps = async () => [{ name: 'Wipe', names: ['wipe'], generic: [], command: 'sudo rm -rf /' },
    { name: 'Google Chrome', names: ['google chrome'], generic: [], command: '/usr/bin/google-chrome-stable' }];
  const inst = createInstant({ desk, apps });
  for (const t of ['type sudo reboot', 'open wipe', 'open chrome', 'type rm -rf ~']) assert.equal(await inst.handle(t), false, t);
  await inst.idle();
  assert.deepEqual(desk.calls, []);
});

test('a failed desk step is an error; the next step still runs; without a desk everything goes to the agent', async () => {
  const errors = [], desk = fakeDesk();
  desk.key = async () => { throw new Error('No window on the user screen to send keys to.'); };
  const inst = createInstant({ desk, onError: (m) => errors.push(m), apps: async () => [] });
  assert.equal(await inst.handle('copy'), true);
  assert.equal(await inst.handle('scroll up'), true);
  await inst.idle();
  assert.deepEqual(errors, ['Copy (ctrl+c) did not work: No window on the user screen to send keys to.']);
  assert.deepEqual(desk.calls, [['scroll', 'user', 'up', 5]]);
  assert.equal(await createInstant({ desk: {} }).handle('copy'), false);
  assert.equal(await createInstant({ desk: null }).handle('copy'), false);
});

test('installed apps: Linux .desktop files, Windows Start menu, macOS bundles; open runs the app, else the site, else the agent', async () => {
  // Linux: user folder first, then the system folder; hidden, terminal and non-app entries are skipped.
  const home = tmp(), sys = tmp();
  const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, 'applications', rel)), { recursive: true }); fs.writeFileSync(path.join(dir, 'applications', rel), text); };
  write(sys, 'firefox.desktop', '[Desktop Entry]\nType=Application\nName=Firefox\nName[el]=Φαϊρφοξ\nGenericName=Web Browser\nExec=firefox %u\n[Desktop Action new]\nExec=firefox --new-window\n');
  write(sys, 'org.gnome.Calculator.desktop', '[Desktop Entry]\nType=Application\nName=Calculator\nName[el]=Αριθμομηχανή\nExec=gnome-calculator\n');
  write(sys, 'hidden.desktop', '[Desktop Entry]\nType=Application\nName=Hidden\nNoDisplay=true\nExec=hidden\n');
  write(sys, 'htop.desktop', '[Desktop Entry]\nType=Application\nName=Htop\nTerminal=true\nExec=htop\n');
  write(sys, 'link.desktop', '[Desktop Entry]\nType=Link\nName=Link\nURL=https://x.test\n');
  write(sys, 'kde/code.desktop', '[Desktop Entry]\nType=Application\nName=Visual Studio Code\nExec=/usr/share/code/code %F\n');
  write(home, 'firefox.desktop', '[Desktop Entry]\nType=Application\nName=Firefox\nExec=firefox-custom %U\n');
  const dirs = appDirs({ os: 'linux', env: { XDG_DATA_HOME: home, XDG_DATA_DIRS: `${sys}:relative/dir` }, home: '/nowhere' });
  assert.deepEqual(dirs, [path.join(home, 'applications'), path.join(sys, 'applications')]);
  const apps = await installedApps({ os: 'linux', dirs: [...dirs, path.join(tmp(), 'missing')] });
  assert.deepEqual(apps.map((a) => [a.name, a.command]).sort(), [['Calculator', 'gnome-calculator'], ['Firefox', 'firefox-custom'],
    ['Visual Studio Code', '/usr/share/code/code']]);
  assert.equal(findApp(apps, 'αριθμομηχανη').name, 'Calculator');
  assert.equal(findApp(apps, 'calculator').name, 'Calculator');
  assert.equal(findApp(apps, 'code').name, 'Visual Studio Code');
  assert.equal(findApp(apps, 'studio'), null);
  assert.equal(findApp(apps, 'visual').name, 'Visual Studio Code');
  assert.equal(findApp(apps, 'code', { exact: true }), null);
  // The user's own firefox.desktop replaces the system one, and it has no generic name.
  assert.equal(findApp(apps, 'web browser'), null);
  assert.equal(findApp([{ name: 'Firefox', names: ['firefox'], generic: ['web browser'] }], 'web browser').name, 'Firefox');
  assert.equal(findApp(apps, 'spotify'), null);

  const desk = fakeDesk(), opened = [];
  const web = { open: async (...a) => { opened.push(a); return 'snapshot'; } };
  const inst = createInstant({ desk, web, apps: () => installedApps({ os: 'linux', dirs }) });
  assert.equal(await inst.handle('Άνοιξε την αριθμομηχανή'), true);
  assert.equal(await inst.handle('open Firefox'), true);
  assert.equal(await inst.handle('open spotify'), true);
  assert.equal(await inst.handle('open youtube.com'), true);
  assert.equal(await inst.handle('open gimp'), false);
  await inst.idle();
  // A known site wins over a part of an app name; the app's own name wins over the site.
  const both = createInstant({ desk, web, apps: async () => [{ name: 'Google Chrome', names: ['google chrome'], generic: [], command: 'chrome-x' },
    { name: 'Spotify', names: ['spotify'], generic: [], command: 'spotify-x' }] });
  assert.equal(await both.handle('open google'), true);
  assert.equal(await both.handle('open spotify'), true);
  await both.idle();
  await inst.idle();
  assert.deepEqual(desk.calls, [['launch', 'user', 'gnome-calculator'], ['launch', 'user', 'firefox-custom'], ['launch', 'user', 'spotify-x']]);
  assert.deepEqual(opened, [['user', 'https://open.spotify.com/', { newTab: true }], ['user', 'https://youtube.com/', { newTab: true }],
    ['user', 'https://www.google.com/', { newTab: true }]]);

  // Windows: .lnk files of both Start menus; uninstallers and names the shell would read are skipped.
  const menu = tmp();
  for (const f of ['Spotify.lnk', 'Uninstall Spotify.lnk', 'Tools/Notepad++.lnk', '100%.lnk', 'readme.txt']) {
    fs.mkdirSync(path.dirname(path.join(menu, f)), { recursive: true });
    fs.writeFileSync(path.join(menu, f), '');
  }
  assert.deepEqual(appDirs({ os: 'win32', env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', PROGRAMDATA: 'C:\\ProgramData' } }),
    ['C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs']);
  const win = await installedApps({ os: 'win32', dirs: [menu] });
  assert.deepEqual(win.map((a) => a.command).sort(), [`start "" "${path.join(menu, 'Spotify.lnk')}"`, `start "" "${path.join(menu, 'Tools/Notepad++.lnk')}"`]);
  const winDesk = fakeDesk('win32');
  const winInst = createInstant({ desk: winDesk, apps: async () => win });
  assert.equal(await winInst.handle('open spotify'), true);
  await winInst.idle();
  assert.deepEqual(winDesk.calls, [['launch', 'user', `start "" "${path.join(menu, 'Spotify.lnk')}"`]]);

  // macOS: .app bundles, not their insides.
  const apps2 = tmp();
  for (const f of ['Safari.app/Contents', 'Notes.app', 'Bad$Name.app', 'tool']) fs.mkdirSync(path.join(apps2, f), { recursive: true });
  assert.ok(appDirs({ os: 'darwin', home: '/Users/a' }).includes('/Users/a/Applications'));
  const mac = await installedApps({ os: 'darwin', dirs: [apps2] });
  assert.deepEqual(mac.map((a) => a.command).sort(), [`open -a "${path.join(apps2, 'Notes.app')}"`, `open -a "${path.join(apps2, 'Safari.app')}"`]);
});

test('an app installed later: a miss on an old list goes to the agent and reads the list again for the next time', async () => {
  let clock = 0, reads = 0;
  const lists = [[], [{ name: 'GIMP', names: ['gimp'], generic: [], command: 'gimp' }]];
  const desk = fakeDesk();
  const inst = createInstant({ desk, now: () => clock, apps: async () => lists[Math.min(reads++, 1)] });
  assert.equal(await inst.handle('open gimp'), false);
  assert.equal(inst.handle('open gimp'), false);
  assert.equal(reads, 1);
  clock += 31000;
  assert.equal(inst.handle('open gimp'), false);
  await tick();
  assert.equal(reads, 2);
  assert.equal(inst.handle('open gimp'), true);
  await inst.idle();
  assert.deepEqual(desk.calls, [['launch', 'user', 'gimp']]);
  await inst.close();
});

test('speed: match p95 and text-to-action p95 are far under 50 ms', async () => {
  const phrases = [...MATCHED.map(([p]) => p), ...FALL_THROUGH];
  const times = [];
  for (let round = 0; round < 50; round++) {
    for (const p of phrases) { const t = performance.now(); match(p, { os: 'linux' }); times.push(performance.now() - t); }
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  const desk = fakeDesk(), toAction = [];
  let t0 = 0;
  const inst = createInstant({ desk, apps: async () => [], onAction: () => toAction.push(performance.now() - t0) });
  for (let i = 0; i < 200; i++) { t0 = performance.now(); await inst.handle(i % 2 ? 'scroll down' : 'copy'); }
  await inst.idle();
  toAction.sort((a, b) => a - b);
  const actP95 = toAction[Math.floor(toAction.length * 0.95)];
  console.log(`instant: match p95 ${(p95 * 1000).toFixed(1)} us over ${times.length} runs; text to action p95 ${(actP95 * 1000).toFixed(1)} us`);
  assert.ok(p95 < 1, `match p95 ${p95} ms`);
  assert.ok(actP95 < 50, `action p95 ${actP95} ms`);
});

// ---- The daemon's agent route: a real control socket, the instant step, the setting ----

class Agent extends EventEmitter {
  constructor({ config }) { super(); this.config = config; this.sent = []; }
  send(text) { this.sent.push(text); }
  warm() {} interrupt() {} reset() {} configure() {} close() {}
  get state() { return { agent: 'idle', session: null, model: this.config.model }; }
}
class Voice extends EventEmitter {
  constructor() { super(); this.listening = false; this.state = 'off'; }
  start() {} stop() {} retag() {} setLang() {}
}

test('daemon: a spoken command runs at once through the desk and shows as an action; the rest and instantCommands off go to the agent', async () => {
  const runtime = path.join(tmp(), 'run'), home = tmp(), made = [];
  const deskCalls = [];
  const platform = { platform: () => Object.assign(new EventEmitter(), { os: 'linux', ownUp: false, start: async () => {}, close() {}, setPeek() {},
    typeText: async () => {}, key: async (...a) => { deskCalls.push(['key', ...a]); }, scroll: async (...a) => { deskCalls.push(['scroll', ...a]); },
    type: async (...a) => { deskCalls.push(['type', ...a]); }, launch: async (...a) => { deskCalls.push(['launch', ...a]); } }) };
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: null,
    provider: { createAgent: (o) => { const a = new Agent(o); made.push(a); return a; } }, speech: null, platform,
    Voice });
  const sock = net.connect(path.join(runtime, 'ctl.sock')), events = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { buf += c; let at; while ((at = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); } });
  const send = (o) => sock.write(JSON.stringify(o) + '\n');
  const until = async (pred) => { for (let i = 0; i < 200; i++) { const e = events.find(pred); if (e) return e; await tick(10); } throw new Error(JSON.stringify(events)); };
  try {
    await new Promise((r) => sock.on('connect', r));
    send({ cmd: 'subscribe' });
    await until((e) => e.ev === 'settings');
    assert.equal(events.find((e) => e.ev === 'settings').values.instantCommands, true);
    // A spoken part, through the voice final event like the mic.
    d.voice.emit('final', { text: 'Scroll down.', engine: 'live' });
    const act = await until((e) => e.ev === 'action');
    assert.deepEqual(act, { ev: 'action', tool: 'scroll', desktop: 'user', label: 'Scroll down on your screen' });
    await until((e) => e.ev === 'log' && e.kind === 'action');
    send({ cmd: 'send', text: 'πάτα enter' });
    await until((e) => e.ev === 'action' && e.label === 'Press enter on your screen');
    // A phrase of the English pack only (the lang setting "mix"): the daemon reaches the pack through instant.handle.
    d.voice.emit('final', { text: 'Scroll up.', engine: 'live' });
    await until((e) => e.ev === 'action' && e.label === 'Scroll up on your screen');
    d.voice.emit('final', { text: 'a tiny bit more', engine: 'live' });
    for (let i = 0; i < 100 && deskCalls.length < 4; i++) await tick(10);
    deskCalls.splice(2, 2).forEach((c, i) => assert.deepEqual(c, [['scroll', 'user', 'up', 5], ['scroll', 'user', 'up', 3]][i]));
    send({ cmd: 'send', text: 'what is on my screen?' });
    for (let i = 0; i < 100 && !made[0].sent.length; i++) await tick(10);
    assert.deepEqual(made[0].sent, ['what is on my screen?']);
    assert.deepEqual(deskCalls, [['scroll', 'user', 'down', 5], ['key', 'user', 'enter']]);
    // Off: the same words go to the agent.
    send({ cmd: 'set', key: 'instantCommands', value: false });
    await until((e) => e.ev === 'settings' && e.values.instantCommands === false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).instantCommands, false);
    send({ cmd: 'send', text: 'scroll down' });
    for (let i = 0; i < 100 && made[0].sent.length < 2; i++) await tick(10);
    assert.deepEqual(made[0].sent, ['what is on my screen?', 'scroll down']);
    assert.equal(deskCalls.length, 2);
    // A bad value is refused and nothing changes.
    send({ cmd: 'set', key: 'instantCommands', value: 'yes' });
    const err = await until((e) => e.ev === 'error');
    assert.equal(err.source, 'ipc');
    assert.equal(d.settings.instantCommands, false);
  } finally {
    sock.destroy();
    await d.close();
  }
});

test('daemon: an early request that an instant command ran never replaces a running agent turn (v6 review M1)', async () => {
  const runtime = path.join(tmp(), 'run'), home = tmp(), made = [], deskCalls = [];
  class Turn extends Agent { replace(text) { this.sent.push(['replace', text]); } }
  const platform = { platform: () => Object.assign(new EventEmitter(), { os: 'linux', ownUp: false, start: async () => {}, close() {}, setPeek() {},
    typeText: async () => {}, key: async (...a) => { deskCalls.push(['key', ...a]); }, scroll: async (...a) => { deskCalls.push(['scroll', ...a]); } }) };
  const d = await createDaemon({ runtime, stateDir: tmp(), settingsFile: path.join(home, 'config.json'), bindsFile: null,
    provider: { createAgent: (o) => { const a = new Turn(o); made.push(a); return a; } }, speech: null, platform,
    Voice });
  try {
    const tag = { mode: 'agent' };
    // A turn runs; then "Scroll down." goes early and runs at once as an instant command.
    d.voice.emit('final', { text: 'Find the cheapest flight to Paris.', engine: 'live', tag });
    d.voice.emit('early', { text: 'Scroll down.', tag });
    // The final heard more words: they go the usual way (a new message), not as a replace of the running turn.
    d.voice.emit('final', { text: 'Scroll down and read the first result.', engine: 'local', tag, early: 'Scroll down.' });
    // The same request again: nothing more goes.
    d.voice.emit('early', { text: 'Scroll up.', tag });
    d.voice.emit('final', { text: 'scroll up', engine: 'local', tag, early: 'Scroll up.' });
    for (let i = 0; i < 100 && made[0].sent.length < 2; i++) await tick(10);
    await tick(20);
    assert.deepEqual(made[0].sent, ['Find the cheapest flight to Paris.', 'Scroll down and read the first result.']);
    assert.deepEqual(deskCalls, [['scroll', 'user', 'down', 5], ['scroll', 'user', 'up', 5]]);
  } finally { await d.close(); }
});

test('without a web option, instant uses the shared Web of the desk (src/tools.js), the same one as the agent tools', async () => {
  const { sharedWeb } = await import('../src/tools.js');
  const desk = fakeDesk(), opened = [];
  desk.stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-instant-web-'));
  const web = sharedWeb(desk);
  web.open = async (...a) => { opened.push(a); return 'snapshot'; };
  const inst = createInstant({ desk, apps: () => [] });
  assert.equal(inst.handle('open youtube.com'), true);
  await inst.idle();
  assert.deepEqual(opened, [['user', 'https://youtube.com/', { newTab: true }]]);
  // Closing instant leaves the shared browser to the agent tools.
  web.close = async () => { throw new Error('closed the shared Web'); };
  await inst.close();
  fs.rmSync(desk.stateDir, { recursive: true, force: true });
});
