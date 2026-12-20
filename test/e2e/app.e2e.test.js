// The real user path of the Electron app: windows, clicks, settings on disk, a restart, the microphone (Chromium's fake
// capture device) and real speech models. Run: xvfb-run -a node --test --test-concurrency=1 test/e2e/*.test.js
// A failing check of a known bug carries { todo: 'bug N' } (docs/QA.md), so the suite stays green and the bug visible.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { skip, modelsSkip, home, cleanHomes, launch, view, hello, readJson, until, quit, clipsDir } from './helper.mjs';

// The pill is the Orb with no buttons: a click opens the panel, and the panel has the settings and the mic buttons.
async function openPanel(app) {
  const pill = await view(app, 'pill');
  await pill.locator('.pill').click();
  return view(app, 'panel');
}
const openSettings = async (app) => (await openPanel(app)).getByLabel('Settings').click();
const toggleMic = async (app) => (await openPanel(app)).getByLabel('Start or stop listening').click();

after(cleanHomes);
const opts = { skip, timeout: 120000 };
const config = (dir) => path.join(dir, 'data', 'config.json');
const appJson = (dir) => path.join(dir, 'data', 'app.json');
// Collect the core events that reach one window.
const record = (page) => page.evaluate(() => { window.__ev = []; window.pilot.onEvent((ev) => window.__ev.push(ev)); });
const events = (page) => page.evaluate(() => window.__ev);
// A settings row by its visible label (the first line of the name; the help text follows it).
const settingsRow = (page, label) => page.locator('.row', { has: page.locator('.name > span', { hasText: new RegExp(`^${label}$`) }) });
// Picks a choice in the themed dropdown of a row.
const choose = async (page, label, choice) => {
  await settingsRow(page, label).locator('button.dd').click();
  await settingsRow(page, label).getByRole('option', { name: choice, exact: true }).click();
};

test('first run: sign-in step, bad key, models step, microphone step, finish opens the pill', opts, async () => {
  const dir = home();
  const app = await launch(dir);
  try {
    const fr = await view(app, 'firstrun');
    await fr.getByText('Sign in', { exact: true }).waitFor();
    // The agent program comes from node_modules in a dev tree, so the sign-in form follows at once.
    await fr.getByPlaceholder('Paste your API key').waitFor({ timeout: 30000 });
    // The provider picker: a dropdown of the catalog names, in groups.
    const picked = () => fr.locator('.picker button.dd').textContent();
    const pick = async (name) => {
      await fr.locator('.picker button.dd').click();
      await fr.getByRole('option', { name, exact: true }).click();
      await until(async () => (await picked()) === name, { what: `${name} selected`, timeout: 30000 });
    };
    assert.equal(await picked(), 'Anthropic (Claude)');
    await fr.locator('.picker button.dd').click();
    const groups = await fr.locator('.ddgroup').allTextContents();
    assert.deepEqual(groups, ['Subscription', 'Cloud API', 'On this computer', 'Other']);
    assert.equal(await fr.getByRole('option').count(), 13);
    await fr.locator('.picker button.dd').click();
    // A short key never leaves the window.
    await fr.getByPlaceholder('Paste your API key').fill('abc');
    await fr.getByText('Use the key').click();
    await fr.getByText('The key is not valid. Paste the whole key.').waitFor();
    // Provider step: OpenAI, a cloud API provider (key field, key page link, no download), then back to Anthropic.
    await pick('OpenAI (ChatGPT, Codex)');
    await fr.getByPlaceholder('Paste your API key').waitFor({ timeout: 30000 });
    await pick('Groq');
    await until(() => readJson(config(dir)).provider === 'groq', { what: 'provider groq on disk' });
    await fr.getByText('Get a key', { exact: true }).waitFor({ timeout: 30000 });
    await pick('Anthropic (Claude)');
    await fr.getByPlaceholder('Paste your API key').waitFor({ timeout: 30000 });
    await fr.getByText('Next', { exact: true }).click();
    // Models step: no models in this home, so it offers the download with its size.
    await fr.getByText('Speech models', { exact: true }).waitFor();
    const size = await fr.locator('.msg').textContent();
    assert.match(size, /^The download is at most \d+ MB\.$/);
    await fr.getByText('Later', { exact: true }).click();
    await fr.getByText('Microphone', { exact: true }).waitFor();
    // The fake capture device works, so no microphone error shows.
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(await fr.locator('.msg').textContent(), /did not start/);
    await fr.getByText('Finish', { exact: true }).click();
    await view(app, 'pill');
    await until(() => readJson(appJson(dir)).firstRunDone === true, { what: 'firstRunDone in app.json' });
    assert.equal(readJson(config(dir)).provider ?? 'claude', 'claude');
  } finally { await quit(app); }
});

test('settings: theme, line height and voice reply change, survive a restart, and apply', opts, async () => {
  const dir = home({ firstRunDone: true });
  let app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    await choose(st, 'Theme', 'Dark');
    await until(() => readJson(config(dir)).theme === 'dark', { what: 'theme dark on disk' });
    assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark');
    assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors), true);
    await settingsRow(st, 'Line height').getByLabel('More').click();
    await until(() => readJson(config(dir)).lineHeight === 1.7, { what: 'lineHeight 1.7 on disk' });
    await settingsRow(st, 'Speak the answer').getByRole('switch').click();
    await until(() => readJson(config(dir)).voiceReply === false, { what: 'voiceReply false on disk' });
    assert.equal((fs.statSync(config(dir)).mode & 0o777), 0o600);
  } finally { await quit(app); }

  app = await launch(dir);
  try {
    // The core loads after the pill draws, so the saved theme comes a moment after the start.
    await until(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource === 'dark'), { what: 'the saved dark theme' });
    const pill = await view(app, 'pill');
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    await settingsRow(st, 'Theme').locator('button.dd').waitFor();
    assert.equal(await settingsRow(st, 'Theme').locator('button.dd span').textContent(), 'Dark');
    assert.equal(await settingsRow(st, 'Line height').locator('.stepper span').textContent(), '1.7');
    assert.equal(await settingsRow(st, 'Speak the answer').getByRole('switch').getAttribute('aria-checked'), 'false');
    await choose(st, 'Theme', 'Light');
    await until(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource === 'light' && !nativeTheme.shouldUseDarkColors), { what: 'the light theme' });
  } finally { await quit(app); }
});

test('panel: the feed text uses the line height setting', opts, async () => {
  const dir = home({ firstRunDone: true, config: { lineHeight: 1.9 } });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).settings, { what: 'settings' });
    await pill.locator('.pill').click();
    const panel = await view(app, 'panel');
    const fontSize = parseFloat(await panel.locator('.feed').evaluate((el) => getComputedStyle(el).fontSize));
    const line = parseFloat(await panel.locator('.feed').evaluate((el) => getComputedStyle(el).lineHeight));
    assert.equal(Math.round((line / fontSize) * 10) / 10, 1.9);
  } finally { await quit(app); }
});

test('settings: the line height stepper steps down by 0.1 from 2.0', opts, async () => {
  const dir = home({ firstRunDone: true, config: { lineHeight: 2 } });
  const app = await launch(dir);
  try {
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    await settingsRow(st, 'Line height').getByLabel('Less').click();
    await until(() => readJson(config(dir)).lineHeight === 1.9, { what: 'lineHeight 1.9 on disk', timeout: 3000 });
  } finally { await quit(app); }
});

test('settings: the voice speed stepper steps up by 0.1 from 1.0', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    await settingsRow(st, 'Voice speed').getByLabel('More').click();
    await until(() => readJson(config(dir)).voiceRate === 1.1, { what: 'voiceRate 1.1 on disk', timeout: 3000 });
  } finally { await quit(app); }
});

test('settings: the Pilot Cloud rows show plain labels, and the token is a password field', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    const names = await st.locator('.row .name > span').allTextContents();
    assert.ok(names.includes('Server address') && names.includes('Device token'), names.join(', '));
    assert.ok(!names.some((n) => /^[a-z]+[A-Z]\w*$/.test(n)), `a raw key name shows: ${names.join(', ')}`);
    const token = settingsRow(st, 'Device token');
    assert.equal(await token.getByRole('switch').count(), 0);
    assert.equal(await token.locator('input').getAttribute('type'), 'password');
    assert.equal(await token.locator('input').getAttribute('placeholder'), 'Not set');
    // A bad token stays out of the file, and the error never repeats it.
    await record(st);
    await token.locator('input').fill('pc_short');
    await token.locator('input').press('Enter');
    const err = await until(async () => (await events(st)).find((e) => e.ev === 'error' && e.source === 'settings'), { what: 'a settings error' });
    assert.doesNotMatch(err.message, /pc_short/);
    assert.equal(fs.existsSync(config(dir)) ? readJson(config(dir)).cloudToken ?? '' : '', '');
    assert.equal(await token.locator('input').inputValue(), '');
    assert.equal(await settingsRow(st, 'Server address').locator('input').inputValue(), '');
  } finally { await quit(app); }
});

test('settings: a hotkey recorded in the settings window is saved', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    await openSettings(app);
    const st = await view(app, 'settings');
    await st.getByRole('button', { name: 'Advanced settings' }).click();
    await settingsRow(st, 'Stop').locator('button').click();
    await st.keyboard.press('Control+Shift+K');
    await until(() => readJson(config(dir)).keys?.stop === 'CTRL + SHIFT + K', { what: 'keys.stop on disk' });
  } finally { await quit(app); }
});

test('pill: a moved pill keeps its position after a restart', opts, async () => {
  const dir = home({ firstRunDone: true });
  let app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    // The Orb is one 52 x 28 capsule; the page drags the window itself (the `drag` call), so no area of the window manager.
    assert.deepEqual(await pill.locator('.pill').evaluate((el) => [el.offsetWidth, el.offsetHeight, el.textContent]), [52, 28, '']);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('view=pill')).setPosition(123, 211));
    await new Promise((r) => setTimeout(r, 500));
  } finally { await quit(app); }
  app = await launch(dir);
  try {
    await view(app, 'pill');
    const pos = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('view=pill')).getPosition());
    assert.deepEqual(pos, [123, 211]);
  } finally { await quit(app); }
});

test('pill: the mic button of the panel starts and stops listening, and the Orb shows it', { ...opts, skip: modelsSkip }, async () => {
  const dir = home({ firstRunDone: true, models: true });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).state, { what: 'the core state' });
    await toggleMic(app);
    await until(async () => (await hello(pill)).state.listening, { what: 'listening on' });
    assert.equal(await pill.locator('.pill').getAttribute('data-state'), 'listening');
    await toggleMic(app);
    await until(async () => !(await hello(pill)).state.listening, { what: 'listening off' });
    assert.equal(await pill.locator('.pill').getAttribute('data-state'), 'idle');
  } finally { await quit(app); }
});

test('quit: no speech worker process stays after the app quits', { ...opts, skip: modelsSkip }, async () => {
  const dir = home({ firstRunDone: true, models: true, config: { lang: 'en' } });
  const app = await launch(dir);
  const main = app.process().pid;
  // Every speech helper of src/speech/process.js: whisper.js (GPU), parakeet.js (Parakeet, language check), phonemes.js
  // (voices). Which ones start depends on the engine and the machine; with no GPU only the CPU ones start.
  const helperScript = /\/src\/speech\/(whisper|parakeet|phonemes)\.js$/;
  const workers = (ppid) => execFileSync('ps', ['-eo', 'pid=,ppid=,args=']).toString().split('\n')
    .map((l) => l.trim().split(/\s+/)).filter(([, pp, ...a]) => (ppid ? pp === String(ppid) : true) && helperScript.test(a.join(' ')));
  let mine = [];
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).state, { what: 'the core state' });
    await toggleMic(app);
    mine = await until(() => { const w = workers(main); return w.length && w; }, { what: 'a speech worker', timeout: 30000 });
  } finally { await quit(app); }
  await new Promise((r) => setTimeout(r, 2000));
  const left = workers().filter(([pid]) => mine.some(([m]) => m === pid));
  for (const [pid] of left) process.kill(Number(pid));
  assert.deepEqual(left, []);
});

test('dictation: a spoken clip becomes a final part with the installed model, no surprise download', { ...opts, skip: modelsSkip }, async () => {
  const dir = home({ firstRunDone: true, models: true, config: { mode: 'dictate', lang: 'en' } });
  const app = await launch(dir, { audio: path.join(clipsDir, 'en1.wav') });
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).state, { what: 'the core state' });
    await record(pill);
    await toggleMic(app);
    const fin = await until(async () => (await events(pill)).find((e) => e.ev === 'final' || (e.ev === 'models' && e.status === 'downloading')), { what: 'a final part', timeout: 60000 });
    assert.notEqual(fin.ev, 'models', `listening started a download of ${fin.id} (${Math.round(fin.total / 1e6)} MB) while ${'base'} is installed`);
    assert.equal(fin.mode, 'dictate');
    assert.match(fin.text.toLowerCase(), /spreadsheet/);
    // Typing goes through wtype (Wayland). On X11 the feed names the failure; on Wayland a typed event follows.
    const out = await until(async () => (await events(pill)).find((e) => e.ev === 'typed' || (e.ev === 'log' && e.kind === 'error')), { what: 'typed or an error', timeout: 15000 });
    if (!process.env.WAYLAND_DISPLAY) assert.equal(out.ev, 'log', 'typing worked without Wayland');
    else assert.equal(out.ev, 'typed', out.text);
  } finally { await quit(app); }
});

test('panel: a typed message without a sign-in opens the sign-in step and shows no error popup', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).state, { what: 'the core state' });
    await pill.locator('.pill').click();
    const panel = await view(app, 'panel');
    await record(panel);
    await panel.getByLabel('Message').fill('What time is it?');
    await panel.getByLabel('Message').press('Enter');
    await panel.locator('.item.you', { hasText: 'What time is it?' }).waitFor();
    await view(app, 'firstrun', 15000);
    // The failure goes to the sign-in step and the feed, never to a popup: the popups window stays closed.
    assert.ok(!app.windows().some((w) => w.url().includes('view=popups')), 'no popups window for a failure');
    // No raw provider text in the feed.
    const feed = await panel.locator('.feed').textContent();
    assert.doesNotMatch(feed, /\/login|authentication_error|401/);
  } finally { await quit(app); }
});

test('panel: stop and new session reach the core, mode buttons switch the mode', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).state, { what: 'the core state' });
    await pill.locator('.pill').click();
    const panel = await view(app, 'panel');
    await panel.getByText('Dictate', { exact: true }).click();
    await until(async () => (await hello(panel)).state.mode === 'dictate', { what: 'mode dictate' });
    await panel.getByText('Agent', { exact: true }).click();
    await until(async () => (await hello(panel)).state.mode === 'agent', { what: 'mode agent' });
    await record(panel);
    await panel.getByLabel('Stop', { exact: true }).click();
    await panel.getByLabel('New session').click();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await events(panel)).filter((e) => e.ev === 'error').length, 0);
    const s = (await hello(panel)).state;
    assert.equal(s.listening, false);
    assert.equal(s.agent, 'idle');
    assert.equal(s.session, null);
  } finally { await quit(app); }
});

test('security: the renderer has no Node, no navigation, and the app calls check their input', opts, async () => {
  const dir = home({ firstRunDone: true });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    assert.equal(await pill.evaluate(() => typeof require + typeof process), 'undefinedundefined');
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('nope')), { error: 'Unknown call.' });
    assert.equal(await pill.evaluate(() => window.pilot.call('open', '../../etc')), false);
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('login', 'claude', { method: 'apiKey', apiKey: 'a b' })), { error: 'The key is not valid. Paste the whole key.' });
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('ensureModel', 'x'.repeat(200))), { error: 'Unknown model.' });
    // A bad command from a renderer gets the ipc error, the core keeps running.
    await record(pill);
    await pill.evaluate(() => window.pilot.send({ cmd: 'set', key: 'popupSeconds', value: 999 }));
    await until(async () => (await events(pill)).some((e) => e.ev === 'error' && e.source === 'settings'), { what: 'a settings error' });
    const url = pill.url();
    await pill.evaluate(() => { location.href = 'https://example.com/'; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(pill.url(), url);
    assert.equal(await pill.evaluate(() => window.open('https://example.com/')), null);
  } finally { await quit(app); }
});

test('a corrupt config file: the app starts on defaults, the feed says why, the file stays for the user', opts, async () => {
  const dir = home({ firstRunDone: true, config: '{"theme": "dark",' });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    await until(async () => (await hello(pill)).settings, { what: 'settings' });
    assert.equal((await hello(pill)).settings.values.theme, 'system');
    await pill.locator('.pill').click();
    const panel = await view(app, 'panel');
    await panel.locator('.item.error', { hasText: 'is not valid JSON' }).waitFor();
    assert.equal(fs.readFileSync(config(dir), 'utf8'), '{"theme": "dark",');
  } finally { await quit(app); }
});

test('app wiring: mic list, voice and mic calls check their input, Check setup, Export to Downloads, History window, history clear', opts, async () => {
  const token = 'pc_' + 'A'.repeat(43);
  const dir = home({ firstRunDone: true, config: { cloudToken: token, theme: 'dark' } });
  const app = await launch(dir);
  try {
    const pill = await view(app, 'pill');
    // The pill gives its microphones (Chromium's fake device): they become micDevice choices.
    await until(async () => (await hello(pill)).settings?.options?.micDevice?.some((c) => /^[0-9a-f]{64}$/.test(c.value)), { what: 'the app mic in the choices' });
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('mics', 'x')), { error: 'The microphone list is not valid.' });
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('mics', [{ id: 1, label: 'x' }])), { error: 'The microphone list is not valid.' });
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('removeModel', 'x'.repeat(200))), { error: 'Unknown model.' });
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('sampleVoice', 42)), { error: 'Unknown model.' });
    assert.match((await pill.evaluate(() => window.pilot.call('removeModel', 'nope'))).error, /nope|unavailable/);
    assert.deepEqual(await pill.evaluate(() => window.pilot.call('cloudVoices')), []);

    await pill.evaluate(() => window.pilot.call('open', 'settings'));
    const settings = await view(app, 'settings');
    // Only the pill gives the mic list.
    assert.deepEqual(await settings.evaluate(() => window.pilot.call('mics', [])), { error: 'The microphone list is not valid.' });
    // Check setup: each check of the core with a status word.
    await settings.getByRole('button', { name: 'Check setup' }).click();
    await settings.locator('.checks .row.check').first().waitFor({ timeout: 20000 });
    assert.ok(await settings.locator('.checks .row.check').count() >= 5);
    // Export: the file goes to the Downloads folder under a free name, without the token.
    // The OS Downloads folder (with no XDG user dirs, Linux gives the home folder).
    const downloads = await app.evaluate(({ app: a }) => a.getPath('downloads'));
    assert.ok(downloads.startsWith(dir));
    for (const name of ['pilot-settings.json', 'pilot-settings-2.json']) {
      await settings.getByRole('button', { name: 'Export' }).click();
      await until(() => fs.existsSync(path.join(downloads, name)) && fs.statSync(path.join(downloads, name)).size > 0, { what: name });
    }
    await settings.locator('.notice.good').waitFor();
    const file = readJson(path.join(downloads, 'pilot-settings.json'));
    assert.equal(file.pilotSettings, 1);
    assert.equal(file.values.theme, 'dark');
    assert.ok(!fs.readFileSync(path.join(downloads, 'pilot-settings.json'), 'utf8').includes(token));

    // History from the panel; a clear removes the cached feed lines.
    await pill.evaluate(() => window.pilot.send({ cmd: 'send', text: 'remember this line' }));
    await pill.locator('.pill').click();
    const panel = await view(app, 'panel');
    await panel.locator('.feed .item', { hasText: 'remember this line' }).waitFor();
    await panel.getByRole('button', { name: 'History' }).click();
    const history = await view(app, 'history');
    await history.locator('h1', { hasText: 'History and memory' }).waitFor();
    await history.evaluate(() => window.pilot.send({ cmd: 'history_clear', scope: 'all' }));
    await until(async () => !(await hello(pill)).log.some((l) => l.text === 'remember this line'), { what: 'the cleared app feed' });
    await until(async () => (await panel.locator('.feed .item', { hasText: 'remember this line' }).count()) === 0, { what: 'the cleared panel feed' });
  } finally { await quit(app); }
});
