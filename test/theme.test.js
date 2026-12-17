// WCAG AA for the text of the Quickshell UI: each text colour of both palettes in shell/Theme.qml on each surface it is
// drawn on. Glass is see-through, so it counts over a white and over a black page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const qml = fs.readFileSync(new URL('../shell/Theme.qml', import.meta.url), 'utf8');
const palette = (name) => Object.fromEntries([...new RegExp(`\\b${name}: \\{([^}]*)\\}`).exec(qml)[1].matchAll(/(\w+): "(#[0-9a-f]{6,8})"/g)].map((m) => [m[1], m[2]]));

// "#aarrggbb" or "#rrggbb" -> [r, g, b, a].
const rgba = (h) => {
  const a = h.length === 9 ? parseInt(h.slice(1, 3), 16) / 255 : 1, c = h.slice(h.length - 6);
  return [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(a);
};
const over = (fg, bg) => fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3])).concat(1);
const lum = (c) => {
  const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (fg, bg) => { const [x, y] = [lum(fg), lum(bg)].sort((a, b) => b - a); return (x + 0.05) / (y + 0.05); };

// The surface stack under each text colour, from the page up, and the text colours used on it in shell/*.qml.
function pairs(p) {
  const c = (k) => rgba(p[k]), white = [255, 255, 255, 1], black = [0, 0, 0, 1];
  const solid = c('solid');
  const surfaces = {
    'panel': [solid, ['text', 'dim', 'faint', 'accent', 'error', 'ok']],
    'panel field': [over(c('field'), solid), ['text', 'dim', 'faint', 'accent']],
    'panel hover': [over(c('hover'), solid), ['text', 'dim', 'faint', 'accent']],
    'feed well': [over(c('well'), solid), ['text', 'dim', 'faint', 'accent', 'error']],
    'active choice': [over(c('accentSoft'), solid), ['accent']],
    'status tag': [over(c('accentSoft'), solid), ['accent', 'error', 'dim']],
    'peek view': [c('peekBg'), ['faint']],
    'accent fill': [c('accent'), ['onAccent']],
  };
  for (const [page, bg] of [['white page', white], ['black page', black]]) {
    const g = over(c('glass'), bg);
    surfaces[`glass on ${page}`] = [g, ['text', 'dim', 'accent', 'error']];
    surfaces[`glass tag on ${page}`] = [over(c('accentSoft'), g), ['accent']];
    surfaces[`glass chip on ${page}`] = [over(c('hover'), g), ['dim']];
  }
  return Object.entries(surfaces).flatMap(([where, [bg, inks]]) => inks.map((ink) => ({ where, ink, r: ratio(c(ink), bg) })));
}

for (const name of ['dark', 'light']) {
  test(`${name} palette: every text pair meets WCAG AA (4.5:1)`, () => {
    const p = palette(name);
    assert.ok(Object.keys(p).length >= 18, `the ${name} palette is in Theme.qml`);
    const list = pairs(p);
    console.log(`${name}: ` + list.map((x) => `${x.ink} on ${x.where} ${x.r.toFixed(2)}`).join('; '));
    for (const x of list) assert.ok(x.r >= 4.5, `${name}: ${x.ink} on ${x.where} is ${x.r.toFixed(2)}`);
  });
}

test('both palettes have the same colour names', () => {
  assert.deepEqual(Object.keys(palette('dark')).sort(), Object.keys(palette('light')).sort());
});
