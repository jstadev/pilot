// The checks of the shell settings view (shell/SettingsEvent.js, a QML JavaScript library) on the real `settings`
// event of src/settings.js, and on bad input. The library runs here as it runs in Quickshell: plain functions, no imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { defaults, event, update, GROUPS, SCHEMA } from '../src/settings.js';
import { CATALOG } from '../src/providers/catalog.js';

const src = fs.readFileSync(new URL('../shell/SettingsEvent.js', import.meta.url), 'utf8');
assert.match(src, /^\.pragma library\n/);
const lib = vm.runInNewContext(src.replace(/^\.pragma library\n/, '') + '\n;({ parse, progress, haystack, basic, BASIC })', {});
// Objects made in the vm have their own prototypes; compare them as JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));
const TOKEN = 'pc_' + 'a'.repeat(43);

test('the real settings event gives every row of the schema, in its groups', () => {
  const t = lib.parse(event(defaults()));
  assert.deepEqual(plain(t.groups), GROUPS);
  assert.deepEqual(plain(t.schema.map((s) => s.key)), SCHEMA.map((s) => s.key));
  for (const s of SCHEMA) {
    const got = s.key.startsWith('keys.') ? t.values.keys[s.key.slice(5)] : t.values[s.key];
    assert.deepEqual(got, s.secret ? false : s.default, s.key);
  }
  assert.deepEqual(plain(t.options.voiceRate), { min: 0.8, max: 1.5, step: 0.1 });
  assert.deepEqual(plain(t.options.provider), CATALOG.map((p) => ({ value: p.id, label: p.name })));
  assert.equal(t.schema.find((s) => s.key === 'cloudToken').secret, true);
  assert.deepEqual(plain(t.voices), []);
  assert.deepEqual(plain(t.commands), []);
});

test('a saved token reaches the view only as true, never as its text', () => {
  const { values } = update(defaults(), 'cloudToken', TOKEN);
  const ev = event(values);
  const t = lib.parse(ev);
  assert.equal(t.values.cloudToken, true);
  assert.ok(!JSON.stringify(plain(t)).includes(TOKEN));
  // A daemon that sent the text by mistake still gives the view no text.
  assert.equal(lib.parse({ ...ev, values: { ...ev.values, cloudToken: TOKEN } }).values.cloudToken, null);
});

test('a new setting in the schema shows with no change of the view', () => {
  const ev = event(defaults());
  ev.schema.push({ key: 'newThing', type: 'boolean', group: 'Labs', label: 'New thing', help: 'A new switch.' });
  ev.values.newThing = true;
  const t = lib.parse(ev);
  assert.equal(t.values.newThing, true);
  assert.equal(t.groups.at(-1), 'Labs');
  assert.equal(t.schema.at(-1).label, 'New thing');
  assert.ok(lib.haystack(t.schema.at(-1)).includes('labs'));
});

test('bad input: wrong types, sizes and names are dropped', () => {
  for (const bad of [null, 1, 'x', [], { ev: 'settings' }, { values: [] }]) assert.equal(lib.parse(bad), null);
  const ev = event(defaults());
  ev.values.lineHeight = 9; // out of its range
  ev.values.popups = 'yes';
  ev.values.lang = 'x'.repeat(401);
  ev.values.keys.talk = 5;
  ev.schema.push({ key: '__proto__', type: 'string' }, { key: 'a b', type: 'string' }, { key: 'x', type: 'object' },
    { key: 'lang', type: 'number' }, 'row', { key: 'y'.repeat(61), type: 'string' });
  ev.groups = [...ev.groups, 7, '', 'z'.repeat(41), 'Agent'];
  ev.options.effort.push({ value: {}, label: 'Bad' }, { value: 'x', label: 'L'.repeat(81) });
  ev.options.voiceRate = { min: 0, max: 1e9, step: 0.1 }; // more than 1000 steps
  ev.options.constructor = [{ value: 'a', label: 'A' }];
  const t = lib.parse(ev);
  assert.equal(t.values.lineHeight, null);
  assert.equal(t.values.popups, null);
  assert.equal(t.values.lang, null);
  assert.equal(t.values.keys.talk, null);
  assert.equal(t.schema.length, SCHEMA.length);
  assert.equal(t.schema.find((s) => s.key === 'lang').type, 'string');
  assert.deepEqual(plain(t.groups), GROUPS);
  assert.deepEqual(plain(t.options.effort.map((o) => o.value)), ['low', 'medium', 'high']);
  assert.equal(t.options.voiceRate, undefined);
  assert.equal(Object.getPrototypeOf(t.values), Object.getPrototypeOf(lib.parse(event(defaults())).values));
  // Lists are capped.
  ev.schema = Array.from({ length: 500 }, (_, i) => ({ key: 'k' + i, type: 'string' }));
  assert.equal(lib.parse(ev).schema.length, 200);
});

test('the voice catalog and the commands of the daemon', () => {
  const ev = event(defaults());
  ev.voices = [
    { id: 'piper-en-amy', lang: 'en', name: 'Amy', region: 'US', sex: 'female', quality: 'medium', sizeMb: 63.2, installed: true },
    { id: 'piper-el-rapunzelina', lang: 'el', name: 'Rapunzelina', sizeMb: 28, installed: false },
    { id: '../../etc', lang: 'en', name: 'Bad', installed: true },
    { id: 'no-flag', name: 'No flag' },
  ];
  ev.commands = ['ensureModel', 'removeModel', 'sampleVoice', 'rm -rf', 7];
  const t = lib.parse(ev);
  assert.deepEqual(plain(t.voices), [
    { id: 'piper-en-amy', lang: 'en', name: 'Amy', meta: 'English · US · female · medium · 63 MB', sizeMb: 63, installed: true, cloud: false },
    { id: 'piper-el-rapunzelina', lang: 'el', name: 'Rapunzelina', meta: 'Greek · 28 MB', sizeMb: 28, installed: false, cloud: false },
  ]);
  assert.deepEqual(plain(t.commands), ['ensureModel', 'removeModel', 'sampleVoice']);
});

test('download progress events', () => {
  assert.deepEqual(plain(lib.progress({ ev: 'models', id: 'piper-en-amy', received: 10, total: 100, status: 'downloading' })),
    { id: 'piper-en-amy', received: 10, total: 100, status: 'downloading' });
  assert.deepEqual(plain(lib.progress({ id: 'a', received: -1, total: 'x', status: 'done' })), { id: 'a', received: 0, total: 0, status: 'done' });
  for (const bad of [null, { id: 'a', status: 'paused' }, { id: '../x', status: 'done' }, { status: 'done' }]) assert.equal(lib.progress(bad), null);
});

test('voice progress: installing and ready from the daemon are accepted; a cloud voice keeps its cloud mark', () => {
  for (const status of ['downloading', 'installing', 'ready', 'error']) {
    assert.equal(lib.progress({ ev: 'models', id: 'piper-en-alan', received: 1, total: 2, status })?.status, status);
  }
  assert.equal(lib.progress({ ev: 'models', id: 'piper-en-alan', status: 'bogus' }), null);
  const t = lib.parse({ ...event(defaults()), voices: [
    { id: 'piper-en-alan', lang: 'en', name: 'Alan', installed: false },
    { id: 'cloud-sarah', lang: 'en', name: 'Sarah', installed: true, cloud: true }] });
  assert.deepEqual(plain(t.voices.map((v) => [v.id, v.cloud])), [['piper-en-alan', false], ['cloud-sarah', true]]);
  const row = fs.readFileSync(new URL('../shell/VoiceRow.qml', import.meta.url), 'utf8');
  assert.equal((row.match(/!root\.voice\.cloud/g) ?? []).length, 2, 'Remove and Download hide for cloud voices');
});

test('every basic row is a real setting; other rows wait for "Advanced settings"', () => {
  const keys = new Set([...SCHEMA.map((s) => s.key), 'providerKey']);
  for (const k of lib.BASIC) assert.ok(keys.has(k), k);
  assert.equal(lib.basic('lang'), true);
  assert.equal(lib.basic('cloudUrl'), false);
  assert.equal(lib.basic(undefined), false);
});
