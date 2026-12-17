import assert from 'node:assert/strict';
import test from 'node:test';
import { CATALOG, IDS, byId, isCompat } from '../src/providers/catalog.js';
import { checkProvider } from '../src/providers/auth.js';

test('catalog: 13 providers, unique ids, valid URLs, frozen', () => {
  assert.equal(CATALOG.length, 13);
  assert.equal(new Set(IDS).size, IDS.length);
  for (const p of CATALOG) {
    assert.match(p.id, /^[a-z]{2,12}$/);
    assert.ok(['claude', 'codex', 'compat'].includes(p.kind));
    assert.ok(['required', 'optional', 'none'].includes(p.key));
    if (p.baseUrl) {
      const u = new URL(p.baseUrl);
      assert.ok(u.protocol === 'https:' || (p.local && u.hostname === '127.0.0.1'), p.id);
      assert.ok(!p.baseUrl.endsWith('/'), p.id);
    }
    if (p.keyUrl) assert.equal(new URL(p.keyUrl).protocol, 'https:');
    assert.ok(Object.isFrozen(p));
  }
  assert.ok(Object.isFrozen(CATALOG));
  assert.equal(byId('gemini').kind, 'compat');
  assert.ok(isCompat('ollama') && !isCompat('claude') && !isCompat('nope'));
});

test('checkProvider accepts each catalog id and refuses others', () => {
  for (const id of IDS) assert.doesNotThrow(() => checkProvider(id));
  for (const bad of ['x', '', null, 'constructor', '__proto__', ['claude']]) assert.throws(() => checkProvider(bad), /Unknown/);
});
