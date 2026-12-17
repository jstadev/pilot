// UI translation (app/ui/i18n.js and app/ui/i18n/<code>.json): every language has every key, no text is empty, the
// slots match English, the language follows the setting or the OS locale, and Arabic lays out right to left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LANGUAGES, pick, dir, parse, translator, load, setting, choice } from '../app/ui/i18n.js';
import { SCHEMA, GROUPS, options } from '../src/settings.js';
import { CODES } from '../src/lang/index.js';

const DIR = new URL('../app/ui/i18n/', import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, DIR), 'utf8');
const EN = JSON.parse(read('en.json'));
const slots = (s) => (s.match(/\{\w+\}/g) ?? []).sort();

test('every UI language file has every English key, no empty text, and the same {slots}', () => {
  assert.deepEqual(LANGUAGES, CODES, 'the UI languages are the languages of the packs');
  assert.deepEqual(fs.readdirSync(DIR).map((f) => f.replace(/\.json$/, '')).sort(), [...LANGUAGES].sort());
  for (const code of LANGUAGES) {
    const raw = JSON.parse(read(`${code}.json`));
    assert.deepEqual(Object.keys(raw).sort(), Object.keys(EN).sort(), `${code} has the keys of en`);
    for (const [k, v] of Object.entries(raw)) {
      assert.equal(typeof v, 'string', `${code} ${k}`);
      assert.ok(v.trim(), `${code} ${k} is empty`);
      assert.deepEqual(slots(v), slots(EN[k]), `${code} ${k} has the slots of en`);
      assert.ok(!/[\u2014]/.test(v), `${code} ${k} has an em dash`);
    }
  }
});

test('the English file names every setting, group and choice of the settings table', () => {
  for (const g of GROUPS) assert.ok(EN[`group.${g}`], g);
  const opts = options();
  for (const s of SCHEMA) {
    if (s.key.startsWith('keys.')) { assert.ok(EN[`set.${s.key}`], s.key); continue; }
    assert.equal(EN[`set.${s.key}`], s.label, s.key);
    assert.equal(EN[`set.${s.key}.help`], s.help, s.key);
    // Model names and the languages by their own name stay as they are.
    if (Array.isArray(opts[s.key]) && !['provider', 'model', 'uiLanguage', 'voice', 'voiceEl'].includes(s.key)) {
      // Spoken languages are named by Intl.DisplayNames in the UI language (i18n.js choice); auto and mix need text.
      for (const o of opts[s.key]) if (s.key !== 'lang' || ['auto', 'mix'].includes(o.value)) assert.equal(EN[`opt.${s.key}.${o.value}`], o.label, `${s.key}.${o.value}`);
    }
  }
  // No first person in the English text.
  for (const [k, v] of Object.entries(EN)) assert.ok(!/\b(we|our|us)\b/i.test(v), k);
});

test('pick: the setting, else the first OS locale with a language, else English', () => {
  assert.equal(pick('fr', ['de-DE']), 'fr');
  assert.equal(pick('auto', ['pt-BR', 'en-US']), 'pt');
  assert.equal(pick('auto', ['sv-SE', 'zh_TW.UTF-8']), 'zh');
  assert.equal(pick('auto', 'ja'), 'ja');
  assert.equal(pick('auto', []), 'en');
  // Bad input falls back, never throws.
  for (const bad of [undefined, null, 5, 'xx', '__proto__', '../en']) assert.equal(pick(bad, ['xx', 7, null]), 'en');
  assert.equal(dir('ar'), 'rtl');
  assert.equal(dir('he'), 'ltr');
  assert.equal(dir('en'), 'ltr');
});

test('translator: the language, else English, else the key; slots filled', () => {
  const t = translator({ a: 'Hola {name}', c: 'Sí' }, { a: 'Hello {name}', b: 'Bye', c: 'Yes' });
  assert.equal(t('a', { name: 'Ana' }), 'Hola Ana');
  assert.equal(t('a'), 'Hola {name}');
  assert.equal(t('a', {}), 'Hola {name}');
  assert.equal(t('b'), 'Bye');
  assert.equal(t('missing'), 'missing');
  assert.equal(t('toString'), 'toString');
  assert.equal(t('a', { name: '<b>x</b>' }), 'Hola <b>x</b>'); // the UI sets textContent, so this stays text
});

test('parse keeps only short string values; a broken file gives an empty table', () => {
  assert.deepEqual({ ...parse('{"a":"x","b":5,"c":"","d":"' + 'y'.repeat(1001) + '"}') }, { a: 'x' });
  for (const bad of ['', 'not json', '[]', 'null', '"x"', 5, null, 'x'.repeat(300 * 1024)]) assert.deepEqual({ ...parse(bad) }, {});
  const proto = parse('{"__proto__":"x","constructor":"y"}');
  assert.equal(Object.getPrototypeOf(proto), null);
});

test('load reads real files: French with English fallback, Arabic right to left, unknown code is English', async () => {
  const fr = await load('fr', read);
  assert.equal(fr.lang, 'fr');
  assert.equal(fr.t('tray.quit'), 'Quitter');
  assert.equal(fr.t('status.waitingFor', { name: 'Claude' }), 'En attente de Claude');
  const ar = await load('ar', read);
  assert.equal(ar.dir, 'rtl');
  assert.notEqual(ar.t('tray.quit'), 'Quit');
  const xx = await load('../../etc/passwd', (f) => { assert.ok(/^[a-z]{2}\.json$/.test(f), f); return read(f); });
  assert.equal(xx.lang, 'en');
  const broken = await load('de', (f) => (f === 'de.json' ? '{oops' : read(f)));
  assert.equal(broken.t('tray.quit'), 'Quit');
  const gone = await load('de', () => { throw new Error('ENOENT'); });
  assert.equal(gone.t('tray.quit'), 'tray.quit');
});

test('setting and choice translate the schema, with the schema text as fallback', async () => {
  const { t } = await load('de', read);
  const spec = SCHEMA.find((s) => s.key === 'theme');
  assert.deepEqual(setting(t, spec), { ...spec, label: 'Design', help: 'System folgt der hellen oder dunklen Einstellung deines Computers.' });
  assert.equal(setting(t, SCHEMA.find((s) => s.key === 'keys.talk')).help, 'Drück 1 bis 3 von Super, Alt, Strg, Umschalt und eine Taste.');
  assert.deepEqual(choice(t, 'theme', { value: 'dark', label: 'Dark' }), { value: 'dark', label: 'Dunkel' });
  assert.deepEqual(choice(t, 'model', { value: 'claude-opus-5-5', label: 'Opus 5.5' }), { value: 'claude-opus-5-5', label: 'Opus 5.5' });
  const fresh = { key: 'newSetting', label: 'New', help: 'Help' };
  assert.deepEqual(setting(t, fresh), fresh);
});

test('spoken languages are named in the UI language; auto and mix come from the files', () => {
  const t = (k) => ({ 'opt.lang.auto': 'Automatique', 'opt.lang.mix': 'Grec et anglais' })[k] ?? k;
  assert.equal(choice(t, 'lang', { value: 'auto', label: 'Automatic' }, 'fr').label, 'Automatique');
  assert.equal(choice(t, 'lang', { value: 'de', label: 'German' }, 'fr').label, 'allemand');
  assert.equal(choice(t, 'lang', { value: 'ja', label: 'Japanese' }, 'el').label, 'Ιαπωνικά');
  assert.equal(choice(t, 'lang', { value: 'af', label: 'Afrikaans', group: 'More' }, 'en').group, 'More');
  assert.equal(choice(t, 'theme', { value: 'dark', label: 'Dark' }, 'fr').label, 'Dark');
});

test('the History window takes every text from the language files', () => {
  const src = fs.readFileSync(new URL('../app/ui/history.js', import.meta.url), 'utf8');
  const keys = [...src.matchAll(/\bt\(\s*'([\w.]+)'/g), ...src.matchAll(/\? '(hist\.\w+)' : '(hist\.\w+)'/g)].flatMap((m) => m.slice(1));
  assert.ok(keys.length > 40, `${keys.length} keys`);
  for (const k of keys) assert.ok(EN[k], `en.json has ${k}`);
  // No English text left in a label, placeholder or title.
  assert.deepEqual(src.match(/\b(text|placeholder|title|'aria-label'): '[A-Za-z(]/g), null);
  assert.deepEqual(src.match(/\b(say|confirmButton)\('/g), null);
});
