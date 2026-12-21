import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, update, defaults, hotkey, load, save, options, writeBinds, replaceBlock, bindsBlock, TYPES, SCHEMA, GROUPS, event, exported, imported, reset } from '../src/settings.js';

const SETTINGS = new URL('../src/settings.js', import.meta.url).pathname;
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-settings-')); dirs.push(d); return d; };
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('every key takes its allowed values and refuses the rest', () => {
  const good = {
    lang: ['auto', 'mix', 'el', 'en', 'de', 'zh', 'ja', 'ko', 'ar', 'hi', 'sw', 'jv'], mode: ['agent', 'dictate'], model: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    effort: ['low', 'medium', 'high'], popups: [true, false], popupSeconds: [2, 5, 20], popupScale: [0.8, 1, 1.5, 2], pill: ['always', 'active'],
    'keys.talk': ['SUPER + ALT + SPACE'], 'keys.dictate': ['CTRL + F12'], 'keys.stop': ['SUPER + ALT + SHIFT + PAGE_DOWN'], 'keys.peek': ['ALT + 7'],
    provider: ['claude', 'codex', 'gemini', 'ollama', 'custom'], baseUrl: ['', 'https://api.example.com/v1', 'http://127.0.0.1:11434/v1'], answerLength: ['short', 'normal', 'detailed'], lineHeight: [1.2, 1.6, 2], voiceReply: [true, false], shellAccess: [true, false], mainScreen: ['auto', 'DP-1', 'HDMI-A-1'],
    voice: ['auto', 'el_GR-rapunzelina', 'en-US:amy.low'], voiceEl: ['auto', 'el_GR-rapunzelina-low'], voiceRate: [0.8, 1, 1.5], voiceVolume: [0.1, 0.5, 1], speechEngine: ['local', 'cloud'],
    sttModel: ['auto', 'small', 'medium', 'turbo'], theme: ['system', 'dark', 'light'], instantCommands: [true, false],
    memory: [true, false], historyDays: [0, 1, 30, 365], uiLanguage: ['auto', 'en', 'el', 'ar', 'zh', 'pt'],
    cloudUrl: ['', 'https://cloud.example.com', 'http://127.0.0.1:8080'], cloudToken: ['', 'pc_' + 'aB3_-'.repeat(8) + 'xyz'],
    dictationStyle: ['clean', 'verbatim', 'polish'], addressCheck: [true, false], autoUpdate: [true, false], typingEffect: [true, false],
    micDevice: ['default', 'alsa_input.pci-0000_00_1f.3.analog-stereo', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2'],
  };
  const bad = {
    lang: ['xx', 'MIX', 'Auto', 'en-US', 'eng', 'jw', '', 1, null], mode: ['auto', true], model: ['opus', 'claude-opus-4'], effort: ['max', 0],
    popups: ['true', 1, null], popupSeconds: [1, 21, 5.5, '5', NaN], popupScale: [0.7, 2.1, 1.55, '1.5', NaN, null], pill: ['never', false],
    'keys.talk': ['T', 'SUPER', 'SUPER + ALT', 'SUPER + SUPER + T', 'SUPER + ALT + CTRL + SHIFT + T', 'META + T', 'SUPER + F13',
      'SUPER + ALT + ENTER', 'SUPER ALT T', 'SUPER + T + ALT', '', 5, null, ['SUPER', 'T']],
    provider: ['openai', 'Claude', '', null], baseUrl: ['http://api.example.com/v1', 'ftp://x.com', 'https://u:p@x.com', 5, null], answerLength: ['long', 3], lineHeight: [1.1, 2.1, 1.65, '1.6', NaN, Infinity, null],
    voiceReply: ['true', 1], shellAccess: ['true', 1, null], mainScreen: ['', 5, '../x', 'x'.repeat(61), null], voice: ['', 'a b', '../x', 'x'.repeat(81), 5, null], voiceEl: ['', '../x', 5], voiceRate: [0.7, 1.6, 1.05, '1'], voiceVolume: [0, 1.1, 0.55, '1', null],
    speechEngine: ['elevenlabs', true], sttModel: ['large', 'auto ', 1], theme: ['Dark', 'auto', '', true, null], instantCommands: ['true', 1, null],
    memory: ['true', 0, null], historyDays: [-1, 366, 1.5, '30', NaN, null],
    uiLanguage: ['xx', 'EN', 'pt-BR', '', '__proto__', 5, null],
    cloudUrl: ['http://cloud.example.com', 'ftp://x.com', 'not a url', 'https://' + 'x'.repeat(200) + '.com', null],
    cloudToken: ['pc_short', 'pc_' + 'a'.repeat(44), 'xx_' + 'a'.repeat(43), 'pc_' + 'a'.repeat(42) + ' ', null, 5],
    dictationStyle: ['Clean', 'raw', '', true, null], addressCheck: ['true', 1, null], autoUpdate: ['true', 1, 0, null], typingEffect: ['true', 0, null],
    micDevice: ['', '-x', '--target=evil', 'a b', 'a;rm', 'x'.repeat(201), 1, null, true],
  };
  assert.deepEqual(Object.keys(good).sort(), Object.keys(TYPES).sort());
  for (const [key, list] of Object.entries(good)) for (const v of list) assert.deepEqual(check(key, v), { value: v }, `${key} ${v}`);
  for (const [key, list] of Object.entries(bad)) for (const v of list) assert.ok(check(key, v).error, `${key} ${JSON.stringify(v)}`);
  for (const key of ['keys', 'audioCmd', 'socket', '__proto__', 'toString']) assert.match(check(key, 'x').error, /There is no setting/);
  // A secret never comes back in an error; a URL comes back as its origin.
  assert.ok(!check('cloudToken', 'pc_secret-value').error.includes('secret'));
  assert.deepEqual(check('cloudUrl', 'https://cloud.example.com/v1/'), { value: 'https://cloud.example.com' });
});

test('numbers come out in tenths; model follows the provider; voice follows the installed voices', () => {
  assert.deepEqual(check('lineHeight', 1.7000000000000002), { value: 1.7 });
  assert.deepEqual(check('voiceRate', 1.2), { value: 1.2 });
  assert.match(check('lineHeight', 2.5).error, /lineHeight must be a number from 1\.2 to 2\.0 in steps of 0\.1\./);
  assert.match(check('model', 'gpt-6-astra').error, /model must be one of: claude-opus-5-5/);
  assert.deepEqual(check('model', 'gpt-6-astra', { provider: 'codex' }), { value: 'gpt-6-astra' });
  assert.ok(check('model', 'claude-opus-5-5', { provider: 'codex' }).error);
  // A new provider brings its own first model; back to Claude brings Opus.
  const codex = update(defaults(), 'provider', 'codex').values;
  assert.deepEqual([codex.provider, codex.model], ['codex', 'gpt-6-astra']);
  assert.equal(update(codex, 'provider', 'claude').values.model, 'claude-opus-5-5');
  assert.equal(update(update(defaults(), 'model', 'claude-haiku-5-5').values, 'provider', 'claude').values.model, 'claude-haiku-5-5');
  // With the list of speech, only an installed voice is taken.
  assert.deepEqual(update(defaults(), 'voice', 'el-1', ['el-1', 'en-1']).values.voice, 'el-1');
  assert.match(update(defaults(), 'voice', 'el-9', ['el-1']).error, /The voice "el-9" is not installed\./);
  assert.equal(update(defaults(), 'voice', 'auto', []).values.voice, 'auto');
});

test('options: models of the provider, number steps, and the installed voices', () => {
  assert.deepEqual(options({ ...defaults(), provider: 'codex' }).model, [{ value: 'gpt-6-astra', label: 'GPT-6 Astra' }]);
  const o = options();
  assert.deepEqual([o.lineHeight, o.voiceRate, o.popupSeconds, o.popupScale], [{ min: 1.2, max: 2, step: 0.1 }, { min: 0.8, max: 1.5, step: 0.1 },
    { min: 2, max: 20, step: 1 }, { min: 0.8, max: 2, step: 0.1 }]);
  assert.equal(defaults().popupScale, 1.5);
  // Every step of a range is a valid value, and one step past each end is not.
  for (const [key, { min, max, step }] of Object.entries({ lineHeight: o.lineHeight, voiceRate: o.voiceRate, popupSeconds: o.popupSeconds, popupScale: o.popupScale })) {
    for (let v = min; v <= max + 1e-9; v += step) assert.ok(!check(key, v).error, `${key} ${v}`);
    assert.ok(check(key, min - step).error && check(key, max + step).error, key);
  }
  assert.deepEqual(o.voice, [{ value: 'auto', label: 'Best voice for the language' }]);
  // Each language lists its own installed voices.
  const voices = [{ id: 'el-1', lang: 'el', name: 'Rapunzelina', installed: true }, { id: 'en-1', lang: 'en', name: 'Amy', installed: false },
    { id: 'en-2', lang: 'en', name: 'Alan', region: 'GB', sex: 'male', quality: 'medium', installed: true }];
  assert.deepEqual(options(defaults(), voices).voiceEl.map((x) => x.value), ['auto', 'el-1']);
  assert.deepEqual(options(defaults(), voices).voice, [{ value: 'auto', label: 'Best voice for the language' }, { value: 'en-2', label: 'Alan (GB, male, medium)' }]);
  assert.deepEqual(options({ ...defaults(), voice: 'el-1' }).voice.map((x) => x.value), ['auto', 'el-1'], 'the set voice stays a choice without speech');
});

test('hotkeys come out in one spelling: upper case, mods in a fixed order', () => {
  assert.equal(hotkey('super+alt+t'), 'SUPER + ALT + T');
  assert.equal(hotkey(' shift + ctrl + super + page_up '), 'SUPER + CTRL + SHIFT + PAGE_UP');
  assert.equal(hotkey('ALT + SUPER + SPACE'), 'SUPER + ALT + SPACE');
  for (const k of 'A Z 0 9 F1 F12 SPACE RETURN ESCAPE TAB BACKSPACE GRAVE MINUS EQUAL COMMA PERIOD SLASH SEMICOLON APOSTROPHE BACKSLASH BRACKETLEFT BRACKETRIGHT INSERT DELETE HOME END PAGE_UP PAGE_DOWN UP DOWN LEFT RIGHT'.split(' ')) {
    assert.equal(hotkey('SUPER + ' + k), 'SUPER + ' + k);
  }
});

test('the four keys must differ, also when spelled another way', () => {
  const v = defaults();
  assert.match(update(v, 'keys.dictate', 'SUPER + ALT + SPACE').error, /already the talk key/);
  assert.match(update(v, 'keys.talk', 'alt + super + p').error, /already the peek key/);
  const ok = update(v, 'keys.talk', 'SUPER + ALT + T');
  assert.equal(ok.values.keys.talk, 'SUPER + ALT + T');
  assert.equal(v.keys.talk, 'SUPER + ALT + SPACE', 'update does not change the values it gets');
  assert.match(update(v, 'lang', 'xx').error, /lang must be one of: auto, mix, en, el, es/);
});

test('options carry a plain label for each allowed value; only the provider choice names Claude', () => {
  for (const values of [defaults(), { ...defaults(), provider: 'codex', model: 'gpt-6-astra' }]) {
    const o = options(values);
    assert.deepEqual(Object.keys(o), ['provider', 'model', 'effort', 'answerLength', 'mode', 'voice', 'voiceEl', 'voiceRate', 'voiceVolume',
      'lang', 'speechEngine', 'sttModel', 'micDevice', 'dictationStyle', 'historyDays', 'theme', 'lineHeight', 'uiLanguage', 'pill', 'popupSeconds', 'popupScale']);
    for (const [key, list] of Object.entries(o)) {
      if (!Array.isArray(list)) continue;
      for (const { value, label } of list) {
        assert.deepEqual(check(key, value, values), { value });
        assert.ok(label && !/—/.test(label));
        if (key !== 'provider') assert.doesNotMatch(label, /claude/i, `${key} ${label}`);
      }
    }
  }
});

test('load: a missing file gives the defaults; bad values give their default and one warning each', () => {
  const dir = tmp(), file = path.join(dir, 'config.json');
  assert.deepEqual(load(file), { values: defaults(), audioCmd: null, warnings: [] });
  fs.writeFileSync(file, JSON.stringify({ lang: 'el', model: 'gpt', popupSeconds: 50, keys: { talk: 'super+t', peek: 'X' }, audioCmd: ['a', 'b'], other: 1 }));
  const r = load(file);
  assert.equal(r.values.lang, 'el');
  assert.equal(r.values.model, 'claude-opus-5-5');
  assert.equal(r.values.popupSeconds, 5);
  assert.equal(r.values.keys.talk, 'SUPER + T');
  assert.equal(r.values.keys.peek, 'SUPER + ALT + P');
  assert.deepEqual(r.audioCmd, ['a', 'b']);
  assert.equal(r.warnings.length, 3);
  assert.match(r.warnings[0], /model must be one of.*Pilot uses "claude-opus-5-5"\./);
  fs.writeFileSync(file, JSON.stringify({ keys: { talk: 'SUPER + ALT + D' } }));
  assert.deepEqual(load(file).values.keys, defaults().keys);
  assert.match(load(file).warnings[0], /Two Pilot keys are the same/);
  fs.writeFileSync(file, '{ broken');
  assert.deepEqual(load(file).values, defaults());
  assert.match(load(file).warnings[0], /is not valid JSON/);
  // A file from before 1.0 loads unchanged: its keys stay, the new keys get their defaults, no warning.
  const old = { lang: 'en', mode: 'dictate', model: 'claude-haiku-5-5', effort: 'high', popups: false, popupSeconds: 9, pill: 'active',
    keys: { talk: 'SUPER + ALT + T', dictate: 'SUPER + ALT + D', stop: 'SUPER + ALT + ESCAPE', peek: 'SUPER + ALT + P' } };
  fs.writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(load(file), { values: { ...defaults(), ...old }, audioCmd: null, warnings: [] });
  // A provider without its model gets the first model of that provider ("" for compat providers).
  fs.writeFileSync(file, JSON.stringify({ provider: 'codex' }));
  assert.deepEqual([load(file).values.model, load(file).warnings], ['gpt-6-astra', []]);
  fs.writeFileSync(file, JSON.stringify({ provider: 'ollama' }));
  assert.deepEqual([load(file).values.model, load(file).warnings], ['', []]);
  fs.writeFileSync(file, JSON.stringify({ provider: 'ollama', model: 'llama3.2' }));
  assert.deepEqual([load(file).values.model, load(file).warnings], ['llama3.2', []]);
  fs.writeFileSync(file, JSON.stringify({ provider: 'ollama', model: 'bad model' }));
  assert.equal(load(file).values.model, '');
  assert.match(load(file).warnings[0], /Pilot uses ""\./);
  fs.writeFileSync(file, JSON.stringify({ provider: 'codex', model: 'claude-opus-5-5', lineHeight: 3 }));
  assert.equal(load(file).values.model, 'gpt-6-astra');
  assert.match(load(file).warnings[0], /model must be one of: gpt-6-astra\. Pilot uses "gpt-6-astra"\./);
  assert.match(load(file).warnings[1], /lineHeight must be .* Pilot uses 1\.6\./);
  fs.writeFileSync(file, JSON.stringify({ audioCmd: 5 }));
  assert.equal(load(file).audioCmd, null);
  assert.equal(load(file).warnings.length, 1);
});

test('save writes 0600 in a 0700 dir through a rename, keeps other keys, and leaves a broken file alone', () => {
  const dir = path.join(tmp(), 'pilot'), file = path.join(dir, 'config.json');
  save(defaults(), file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), defaults());
  fs.writeFileSync(file, JSON.stringify({ audioCmd: 'arecord', future: { a: 1 }, keys: { extra: 'x' }, lang: 'el' }));
  fs.chmodSync(file, 0o644);
  const inode = fs.statSync(file).ino;
  const v = update(defaults(), 'popups', false).values;
  save(v, file);
  const out = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(out.audioCmd, 'arecord');
  assert.deepEqual(out.future, { a: 1 });
  assert.equal(out.keys.extra, 'x');
  assert.equal(out.lang, 'auto');
  assert.equal(out.popups, false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.notEqual(fs.statSync(file).ino, inode, 'a new file was renamed into place');
  assert.deepEqual(fs.readdirSync(dir), ['config.json'], 'no temporary file is left');
  // The round trip: what save wrote, load reads back.
  assert.deepEqual(load(file).values, v);
  fs.writeFileSync(file, '{ a hand edit');
  assert.throws(() => save(v, file), /is not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ a hand edit');
});

// A real file with the block that install.sh wrote.
const SAMPLE = `-- Keep only your personal keybinding overrides here.
-- o.bind("SUPER + SHIFT + R", "SSH", "xdg-terminal-exec -e ssh your-server")
o.bind("SUPER + H", nil, "voxtype record toggle")
-- pilot:start (written by ~/.local/share/pilot/deploy/install.sh; edit there)
o.bind("SUPER + ALT + SPACE", "Pilot: talk to Claude", "/home/user/.local/bin/pilot listen toggle --mode agent")
o.bind("SUPER + ALT + D", "Pilot: dictate into this window", "/home/user/.local/bin/pilot listen toggle --mode dictate")
o.bind("SUPER + ALT + ESCAPE", "Pilot: stop the agent and the mic", "/home/user/.local/bin/pilot stop")
o.bind("SUPER + ALT + P", "Pilot: show Claude's desktop", "/home/user/.local/bin/pilot peek toggle")
-- pilot:end
-- after the block\r
  o.bind("CTRL + Q", nil, "x")   `;

test('replaceBlock swaps only the Pilot block and keeps every other byte', () => {
  const keys = { ...defaults().keys, talk: 'SUPER + ALT + T', stop: 'SUPER + ALT + ESCAPE' }, block = bindsBlock(keys, '/home/user/.local/bin/pilot');
  const out = replaceBlock(SAMPLE, block);
  const [head, rest] = SAMPLE.split('-- pilot:start'), tail = rest.slice(rest.indexOf('-- pilot:end') + '-- pilot:end'.length);
  assert.equal(out, head + block.join('\n') + tail);
  assert.equal(block[1], 'o.bind("SUPER + ALT + T", "Pilot: talk to the agent", "/home/user/.local/bin/pilot listen toggle --mode agent")');
  // The lines keep what install.sh wrote; only "Claude" became "the agent".
  assert.equal(block.slice(2).join('\n'), SAMPLE.split('\n').slice(5, 9).join('\n').replace(/Claude/g, 'the agent'));
  // Running it again changes nothing.
  assert.equal(replaceBlock(out, block), out);
  // No block: it goes at the end, after a newline the file lacked.
  assert.equal(replaceBlock('a\nb', block), 'a\nb\n' + block.join('\n') + '\n');
  assert.equal(replaceBlock('a\n', block), 'a\n' + block.join('\n') + '\n');
  assert.equal(replaceBlock('', block), block.join('\n') + '\n');
  // A block without its end line runs to the end of the file; two blocks become one.
  assert.equal(replaceBlock('a\n-- pilot:start\nold\n', block), 'a\n' + block.join('\n') + '\n');
  assert.equal(replaceBlock('-- pilot:start\n-- pilot:end\nb\n-- pilot:start x\n-- pilot:end\nc', block), block.join('\n') + '\nb\nc');
});

test('writeBinds writes the file through a rename with its own mode; null when it is missing', () => {
  const dir = tmp(), file = path.join(dir, 'bindings.lua'), link = path.join(dir, 'link.lua');
  assert.equal(writeBinds(defaults().keys, { file }), null);
  fs.writeFileSync(file, SAMPLE);
  fs.chmodSync(file, 0o644);
  fs.symlinkSync(file, link);
  const keys = update(defaults(), 'keys.peek', 'SUPER + ALT + F5').values.keys;
  assert.equal(writeBinds(keys, { file: link, pilot: '/p' }), true);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link stays a link');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, replaceBlock(SAMPLE, bindsBlock(keys, '/p')));
  assert.match(text, /o\.bind\("SUPER \+ ALT \+ F5", "Pilot: show the agent's desktop", "\/p peek toggle"\)/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.equal(writeBinds(keys, { file, pilot: '/p' }), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bindings.lua', 'link.lua']);
});

test('node src/settings.js --write-binds follows the saved keys', async () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.config/hypr'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config/pilot'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/pilot/config.json'), JSON.stringify({ keys: { stop: 'CTRL + ALT + ESCAPE' } }));
  const binds = path.join(home, '.config/hypr/bindings.lua');
  fs.writeFileSync(binds, SAMPLE);
  const run = (...args) => new Promise((resolve) => execFile(process.execPath, [SETTINGS, ...args], { env: { ...process.env, HOME: home } },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
  const first = await run('--write-binds');
  assert.deepEqual(first, { code: 0, stdout: 'written\n', stderr: '' });
  assert.match(fs.readFileSync(binds, 'utf8'), new RegExp(`o\\.bind\\("ALT \\+ CTRL \\+ ESCAPE", "Pilot: stop the agent and the mic", "${home}/\\.local/bin/pilot stop"\\)`));
  assert.deepEqual(await run('--write-binds'), { code: 0, stdout: '', stderr: '' });
  assert.equal((await run()).code, 2);
});

test('schema: one entry per key drives types, defaults, groups and the event', () => {
  assert.deepEqual(SCHEMA.map((s) => s.key), Object.keys(TYPES));
  for (const s of SCHEMA) {
    assert.ok(GROUPS.includes(s.group), s.key);
    assert.ok(s.label && s.help && !/—/.test(s.label + s.help), s.key);
    assert.equal(typeof s.default, s.type, s.key);
    // Every default passes its own check.
    assert.deepEqual(check(s.key, s.default), { value: s.default }, s.key);
  }
  const ev = event({ ...defaults(), cloudToken: 'pc_' + 'a'.repeat(43) });
  assert.equal(ev.values.cloudToken, true);
  assert.deepEqual(ev.groups, GROUPS);
  assert.deepEqual(ev.schema.find((s) => s.key === 'cloudToken'), { key: 'cloudToken', type: 'string', group: 'Pilot Cloud',
    label: 'Device token', help: 'Paste your Pilot Cloud device token. Leave it empty to remove it.', secret: true });
  // No function or rule leaks into the event: it is plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(ev)), ev);
});

test('export, import and reset: a round trip through a file; a bad file changes nothing', () => {
  const token = 'pc_' + 'b'.repeat(43);
  const mine = { ...defaults(), provider: 'codex', model: 'gpt-6-astra', lineHeight: 1.8, voiceVolume: 0.6, theme: 'light', cloudToken: token,
    keys: { ...defaults().keys, talk: 'ALT + CTRL + T' } };
  const file = JSON.stringify(exported(mine));
  assert.ok(!file.includes(token), 'the token stays out of an export');
  // Into another computer with its own token: every value comes over, the token stays.
  const other = { ...defaults(), cloudToken: '' };
  const r = imported(other, file);
  assert.deepEqual(r.values, { ...mine, cloudToken: '' });
  // A plain object of some keys works too, and the model is checked against the provider of the file.
  assert.deepEqual(imported(defaults(), '{"theme":"dark","keys":{"stop":"CTRL + ALT + S"}}').values,
    { ...defaults(), theme: 'dark', keys: { ...defaults().keys, stop: 'ALT + CTRL + S' } });
  assert.equal(imported(defaults(), '{"model":"gpt-6-astra","provider":"codex"}').values.model, 'gpt-6-astra');
  const bad = [
    ['not json', /not valid JSON/], ['[1,2]', /JSON object/], ['"x"', /JSON object/], ['null', /JSON object/],
    ['{"theme":"pink"}', /theme must be one of.*Nothing changed/], ['{"lineHeight":9}', /lineHeight must be.*Nothing changed/],
    ['{"themes":"dark"}', /unknown setting "themes"/], ['{"__proto__":{"theme":"dark"}}', /unknown setting "__proto__"/],
    ['{"keys":{"talk":"SUPER + ALT + D"}}', /same/], ['{"keys":{"talk":"T"}}', /keys.talk must be/],
    ['{"pilotSettings":2,"values":{}}', /unknown version/], ['{"voice":"en-9"}', /not installed/],
    ['{"theme":"dark","popups":"yes"}', /popups must be true or false/], [' '.repeat(70000), /64 KB/],
  ];
  for (const [text, error] of bad) {
    const r = imported(other, text, ['en-1']);
    assert.match(r.error, error, text.slice(0, 40));
    assert.equal(r.values, undefined);
  }
  assert.match(imported(other, 5).error, /JSON file/);
  // The token in an imported file is ignored, never taken and never echoed.
  const sneaky = imported(other, JSON.stringify({ cloudToken: token }));
  assert.equal(sneaky.values.cloudToken, '');
  // Reset: the defaults; the device token stays.
  assert.deepEqual(reset(mine), { ...defaults(), cloudToken: token });
});

test('import of a bad file leaves the saved file unchanged (real file)', () => {
  const dir = tmp(), file = path.join(dir, 'config.json');
  save({ ...defaults(), theme: 'dark' }, file);
  const before = fs.readFileSync(file, 'utf8');
  const r = imported(load(file).values, '{"theme":"light","lineHeight":7}');
  assert.ok(r.error);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const ok = imported(load(file).values, '{"theme":"light","lineHeight":1.4}');
  save(ok.values, file);
  assert.deepEqual([load(file).values.theme, load(file).values.lineHeight], ['light', 1.4]);
});

test('lang: auto for a new user, a saved language stays, tier 1 first and the other languages under More', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-lang-'));
  try {
    const file = path.join(dir, 'config.json');
    assert.equal(load(file).values.lang, 'auto', 'no file: a new user');
    fs.writeFileSync(file, JSON.stringify({ lang: 'mix' }));
    assert.equal(load(file).values.lang, 'mix', 'an existing config keeps its language');
    fs.writeFileSync(file, JSON.stringify({ lang: 'klingon' }));
    const bad = load(file);
    assert.equal(bad.values.lang, 'auto');
    assert.match(bad.warnings[0], /lang must be one of/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const list = options().lang;
  assert.deepEqual(list.slice(0, 2), [{ value: 'auto', label: 'Automatic' }, { value: 'mix', label: 'Greek and English' }]);
  const tier1 = ['en', 'el', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko'];
  assert.deepEqual(list.slice(2, 19).map((c) => c.value), tier1);
  assert.ok(list.slice(0, 19).every((c) => !c.group && c.label));
  assert.ok(list.slice(19).length > 70 && list.slice(19).every((c) => c.group === 'More' && /^[a-z]{2}$/.test(c.value) && c.label));
  assert.equal(new Set(list.map((c) => c.value)).size, list.length, 'no language twice');
});
