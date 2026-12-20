// The Electron pill: the window fits the 52 x 28 capsule and its shadow, and the `drag` call of the main process takes
// a whole-number position from the pill page only. The pill page itself is tested in appwire.ui.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const main = fs.readFileSync(new URL('../app/main.js', import.meta.url), 'utf8');

test('the pill window is 64 x 40: the capsule and room for its shadow', () => {
  assert.match(main, /pill: \{ \.\.\.glass, width: 64, height: 40 \}/);
});

test('the drag call moves the pill window and refuses another view or a bad position', () => {
  const line = main.split('\n').find((l) => l.trimStart().startsWith('drag: (view, x, y)'));
  assert.ok(line, 'main.js has a drag call');
  // The handler, run with a fake window table.
  const moved = [];
  const windows = new Map([['pill', { setPosition: (x, y) => moved.push([x, y]) }]]);
  const drag = new Function('windows', `return { ${line.trim().replace(/,$/, '')} }.drag;`)(windows);
  assert.equal(drag('pill', 10, 20), true);
  assert.deepEqual(moved, [[10, 20]]);
  for (const bad of [['panel', 1, 2], ['pill', 1.5, 2], ['pill', '1', 2], ['pill', NaN, 2], ['pill', 1, Infinity], ['pill', 1e9, 2], ['pill', null, undefined]]) {
    assert.deepEqual(drag(...bad), { error: 'Unknown call.' }, JSON.stringify(bad));
  }
  assert.equal(moved.length, 1, 'a bad call moves nothing');
});

test('the pill page has no text, no gear and no chip: the old pill strings are gone from it', () => {
  const ui = fs.readFileSync(new URL('../app/ui/app.js', import.meta.url), 'utf8');
  const pill = ui.slice(ui.indexOf('function pill()'), ui.indexOf('async function reportMics'));
  assert.ok(pill.length > 200);
  assert.doesNotMatch(pill, /icon\('gear'\)|iconButton|placeholder\(\)|class: 'text'|class: 'grip'/);
});
