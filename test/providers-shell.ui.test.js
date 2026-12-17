// The provider rows of the Linux shell: the checks of shell/SettingsEvent.js on the catalog, the keys and the `models`
// reply (bad input included), and a static check that every Text of the new QML parts shows plain text only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CATALOG } from '../src/providers/catalog.js';
import { defaults, event } from '../src/settings.js';

const src = fs.readFileSync(new URL('../shell/SettingsEvent.js', import.meta.url), 'utf8');
const lib = vm.runInNewContext(src.replace(/^\.pragma library\n/, '') + '\n;({ parse, progress, providerChoices, providerModels, providerSays, isModelId })', {});
const plain = (v) => JSON.parse(JSON.stringify(v));
const withCatalog = (keys = {}, providers = CATALOG) => {
  const ev = event(defaults());
  return { ...ev, options: { ...ev.options, provider: CATALOG.map((p) => ({ value: p.id, label: p.name })) }, providers, keys };
};

test('shell: the catalog adds a key row and an address row after the provider row', () => {
  const t = lib.parse(withCatalog({ openrouter: true, gemini: 'sk-secret-text' }));
  const keys = t.schema.map((s) => s.key);
  const at = keys.indexOf('provider');
  assert.deepEqual(plain(keys.slice(at, at + 3)), ['provider', 'providerKey', 'baseUrl']);
  assert.equal(t.providers.length, CATALOG.length);
  assert.equal(t.keys.openrouter, true);
  // A key text where a flag belongs gives false, and the text is nowhere in the result.
  assert.equal(t.keys.gemini, false);
  assert.ok(!JSON.stringify(plain(t)).includes('sk-secret-text'));
  // Without a catalog (an older core) the schema stays as it came.
  assert.deepEqual(plain(lib.parse(event(defaults())).schema.map((s) => s.key)), event(defaults()).schema.map((s) => s.key));
  // A schema entry named providerKey from the daemon is not taken twice.
  const ev = withCatalog();
  const twice = lib.parse({ ...ev, schema: [...ev.schema, { key: 'providerKey', type: 'string', group: 'Agent', label: 'x' }] });
  assert.equal(twice.schema.filter((s) => s.key === 'providerKey').length, 1);
});

test('shell: bad catalog entries are dropped; only https key pages and http(s) addresses stay', () => {
  const bad = [
    { id: 'evil', name: 'Evil', kind: 'compat', baseUrl: 'file:///etc/passwd', key: 'none', local: true, keyUrl: 'javascript:alert(1)' },
    { id: 'plain', name: 'Plain', kind: 'compat', baseUrl: 'http://127.0.0.1:1/v1', key: 'optional', local: true, keyUrl: 'http://x.example/keys' },
    { id: 'BAD ID', name: 'x', kind: 'compat', baseUrl: '', key: 'none' },
    { id: 'nokind', name: 'x', kind: 'shell', baseUrl: '', key: 'none' },
    { id: 'nokey', name: 'x', kind: 'compat', baseUrl: '', key: 'maybe' },
    { id: 'noname', name: '', kind: 'compat', baseUrl: '', key: 'none' },
    null, 'text', 5,
  ];
  const t = lib.parse(withCatalog({}, bad));
  assert.deepEqual(plain(t.providers.map((p) => [p.id, p.baseUrl, p.keyUrl])), [['evil', '', ''], ['plain', 'http://127.0.0.1:1/v1', '']]);
  assert.deepEqual(plain(lib.parse(withCatalog({}, 'not a list')).providers), []);
});

test('shell: the picker groups the catalog names; only allowed ids', () => {
  const t = lib.parse(withCatalog());
  const choices = plain(lib.providerChoices(t.providers, t.options.provider));
  assert.deepEqual(choices.map((c) => c.group).filter((g, i, a) => a.indexOf(g) === i), ['Subscription', 'Cloud API', 'On this computer', 'Other']);
  assert.deepEqual(choices.filter((c) => c.group === 'Subscription').map((c) => c.label), ['Anthropic (Claude)', 'OpenAI (ChatGPT, Codex)']);
  assert.deepEqual(choices.filter((c) => c.group === 'On this computer').map((c) => c.value), ['ollama', 'lmstudio', 'vllm']);
  assert.deepEqual(choices.filter((c) => c.group === 'Other').map((c) => c.value), ['custom']);
  assert.equal(choices.length, CATALOG.length);
  assert.deepEqual(plain(lib.providerChoices(t.providers, [{ value: 'groq', label: 'x' }])).map((c) => c.value), ['groq']);
});

test('shell: the models reply is checked; a download progress is not taken for one', () => {
  const many = Array.from({ length: 600 }, (_, i) => ({ id: `m-${i}` }));
  const r = plain(lib.providerModels({ ev: 'models', provider: 'ollama', models: [{ id: 'llama3.2:3b', label: 'Llama 3.2' }, { id: 'bad id' }, { id: 7 }, null, { id: 'x'.repeat(201) }, { id: 'qwen/qwen3' }] }));
  assert.deepEqual(r, { provider: 'ollama', models: [{ value: 'llama3.2:3b', label: 'Llama 3.2' }, { value: 'qwen/qwen3', label: 'qwen/qwen3' }], error: '' });
  assert.equal(lib.providerModels({ ev: 'models', provider: 'ollama', models: many }).models.length, 500);
  assert.equal(lib.providerModels({ ev: 'models', provider: 'ollama', models: [], error: 'connect ECONNREFUSED' }).error, 'connect ECONNREFUSED');
  assert.equal(lib.providerModels({ ev: 'models', provider: '../x' }), null);
  assert.equal(lib.providerModels({ ev: 'models', id: 'whisper-small', status: 'downloading' }), null);
  assert.equal(lib.progress({ ev: 'models', provider: 'ollama', id: 'x', status: 'ready' }), null);
  assert.ok(lib.progress({ ev: 'models', id: 'whisper-small', status: 'downloading', received: 1, total: 2 }));
  assert.equal(lib.isModelId('mistralai/mixtral-8x22b'), true);
  assert.equal(lib.isModelId('bad model!'), false);
});

test('shell: provider failures in plain words', () => {
  assert.equal(lib.providerSays('Ollama', 'connect ECONNREFUSED 127.0.0.1:11434'),
    'Ollama does not answer. Make sure that the server runs and the address is correct, then click Refresh.');
  assert.equal(lib.providerSays('Groq', 'HTTP 401 Unauthorized'), 'Groq does not accept the key. Check the key or save a new one.');
  assert.equal(lib.providerSays('Groq', 'This model cannot use tools. Choose another model.'), 'This model cannot use tools. Choose another model.');
  assert.equal(lib.providerSays('Groq', 'No API key for groq.'), 'Save a key for Groq first.');
  assert.equal(lib.providerSays('Groq', 'Bad gateway'), 'Bad gateway');
  assert.equal(lib.providerSays('Groq', ''), 'The models did not load. Try again.');
});

// Each Text block of the new parts sets textFormat: Text.PlainText, so a server text never renders as rich text.
test('shell: every Text of the provider rows and the dropdown is plain text', () => {
  const blocks = (text) => [...text.matchAll(/^(\s*)Text \{\n([\s\S]*?)^\1\}/gm)].map((m) => m[2]);
  const view = fs.readFileSync(new URL('../shell/SettingsView.qml', import.meta.url), 'utf8');
  const part = view.slice(view.indexOf('id: providerC'), view.indexOf('id: switchC'));
  const dropdown = fs.readFileSync(new URL('../shell/Dropdown.qml', import.meta.url), 'utf8');
  const all = [...blocks(part), ...blocks(dropdown)];
  assert.ok(all.length >= 4, `${all.length} Text blocks`);
  for (const b of all) assert.match(b, /^\s*textFormat: Text\.PlainText$/m, b.trim().split('\n')[0]);
  // The key is never shown: the key field is a secret TextSetting (password echo) in the key row.
  const key = part.slice(part.indexOf('id: keyC'), part.indexOf('id: baseUrlC'));
  assert.match(key, /secret: true/);
  assert.match(fs.readFileSync(new URL('../shell/TextSetting.qml', import.meta.url), 'utf8'), /echoMode: root\.secret \? TextInput\.Password/);
});
