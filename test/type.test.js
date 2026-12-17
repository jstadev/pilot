// Headless tests for src/type.js: spacing of dictated parts and the shared retry and error text of every writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spaced, typeText } from '../src/type.js';
import { utf8Lang } from '../src/desk.js';

test('spaced: one space before a later part, none before punctuation', () => {
  assert.equal(spaced('  hello   world ', false), 'hello world');
  assert.equal(spaced('Γειά σου', true), ' Γειά σου');
  assert.equal(spaced(', and', true), ', and');
  assert.equal(spaced('   ', true), '');
});

test('typeText: the writer gets the spaced text; one retry; the real first error line', async () => {
  const got = [];
  assert.equal(await typeText('hello', { space: true, write: async (t) => { got.push(t); } }), ' hello');
  assert.deepEqual(got, [' hello']);
  let n = 0;
  const flaky = async () => { if (++n === 1) throw new Error('focus moved'); };
  assert.equal(await typeText('ok', { write: flaky }), 'ok');
  assert.equal(n, 2);
  const err = Object.assign(new Error('wtype failed'), { stderr: 'Compositor does not support the virtual keyboard protocol\nmore' });
  await assert.rejects(typeText('x', { write: async () => { throw err; } }), { message: 'Typing into your window failed: Compositor does not support the virtual keyboard protocol' });
  await assert.rejects(typeText('x', { write: async () => { throw new Error(''); } }), { message: 'Typing into your window failed.' });
  await assert.rejects(typeText('x'.repeat(8001), { write: async () => {} }), /too long/);
  assert.equal(await typeText(' ', { write: async () => { throw new Error('not called'); } }), '');
});

test('utf8Lang: wtype always gets a UTF-8 locale, or Greek text fails to type', () => {
  assert.equal(utf8Lang('en_US.UTF-8'), 'en_US.UTF-8');
  assert.equal(utf8Lang('el_GR.utf8'), 'el_GR.utf8');
  assert.equal(utf8Lang('C'), 'C.UTF-8');
  assert.equal(utf8Lang('POSIX'), 'C.UTF-8');
  assert.equal(utf8Lang(''), 'C.UTF-8');
});
