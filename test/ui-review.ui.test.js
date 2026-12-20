// Round 6 UI review (app/ui and shell): text from the agent, a device or a server shows as plain text in every QML
// Text; long words wrap in the panel feed and the popups; the confirmation pill speaks the UI language and mirrors in
// Arabic; toggle buttons say whether they are on; the pill text opens the panel with Enter and Space. The pages run in
// Chromium with a fake window.pilot, as appwire.ui.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { dir, parse } from '../app/ui/i18n.js';
import * as settingsStore from '../src/settings.js';

// QML Text renders text that looks like HTML as rich text (Text.AutoText): a microphone name such as
// <img src="http://host/x"> would load that image. Each Text { } block with a text binding that is not a plain string
// literal must set textFormat: Text.PlainText.
test('every QML Text that shows a bound value sets textFormat: Text.PlainText', () => {
  const bad = [];
  for (const name of fs.readdirSync('shell').filter((f) => f.endsWith('.qml'))) {
    const src = fs.readFileSync(path.join('shell', name), 'utf8');
    for (const m of src.matchAll(/(^|\n)([ \t]*)Text\s*\{/g)) {
      let depth = 0, i = m.index + m[0].length - 1, end = i;
      for (; end < src.length; end++) { if (src[end] === '{') depth++; else if (src[end] === '}' && --depth === 0) break; }
      // Only the block's own lines (one level deep), not nested items.
      const own = src.slice(i + 1, end).split('\n').filter((l) => l.startsWith(m[2] + '  ') && !l.startsWith(m[2] + '   '));
      const text = own.find((l) => /^\s*text:/.test(l));
      if (!text || /^\s*text:\s*("[^"]*"|qsTr\("[^"]*"\))\s*$/.test(text)) continue;
      if (!own.some((l) => /^\s*textFormat:\s*Text\.PlainText\s*$/.test(l))) bad.push(`${name}: ${text.trim()}`);
    }
  }
  assert.deepEqual(bad, []);
});

const UI = path.resolve('app/ui');
const browsers = path.join(os.homedir(), '.cache/ms-playwright');
const exe = fs.existsSync(browsers) ? fs.readdirSync(browsers).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
  .map((d) => path.join(browsers, d, 'chrome-linux64/chrome')).find((f) => fs.existsSync(f)) : null;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const read = (code) => parse(fs.readFileSync(path.join(UI, 'i18n', `${code}.json`), 'utf8'));
const LONG = 'https://example.com/' + 'a'.repeat(400);
const hello = (lang, view) => ({ view, replay: [], push: false, loginMethods: ['apiKey'],
  state: { ev: 'state', listening: false, agent: 'idle', mode: 'dictate', voice: 'off', peek: true },
  settings: settingsStore.event(settingsStore.defaults()), log: [{ ev: 'log', at: 1, kind: 'claude', text: LONG }],
  i18n: { setting: lang, lang, dir: dir(lang), strings: { ...read('en'), ...read(lang) } } });
const FAKE = (h) => `window.sent = []; window.calls = []; window.listeners = [];
window.pilot = { send: (m) => sent.push(m), onEvent: (fn) => listeners.push(fn), mic() {},
  call: async (name, ...args) => { calls.push([name, ...args]); return name === 'hello' ? ${JSON.stringify(h)} : null; } };
window.emit = (ev) => listeners.forEach((fn) => fn(ev));`;

