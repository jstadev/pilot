// Review of the action files (lane v6-agentsec2): each test fails without its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Desk } from '../src/desk.js';
import { Screen } from '../src/screen.js';
import { EVAL_GUARD, evalIsolated, timed } from '../src/web.js';
import { Gate, useGate } from '../src/safety.js';
import { toolDefinitions } from '../src/tools.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-as2-'));

// A fake Hyprland: the user's window 0xa has the focus, a terminal 0xb. focusTo: the window a focus dispatch really focuses
// (null: the one asked for). Records every call.
function fakeHypr({ focusTo = null } = {}) {
  const st = { pos: { x: 900, y: 700 }, active: '0xa', calls: [] };
  const clients = [
    { address: '0xa', class: 'firefox', title: 'User page', at: [600, 0], size: [600, 800] },
    { address: '0xb', class: 'foot', title: 'pilot', at: [0, 0], size: [300, 200] },
  ];
  const exec = async (cmd, args) => {
    st.calls.push([cmd, ...args].join(' '));
    if (cmd !== 'hyprctl') return '';
    if (args[0] === 'cursorpos') return `${st.pos.x}, ${st.pos.y}`;
    if (args[0] === 'activewindow') return JSON.stringify({ address: st.active });
    if (args[0] === 'clients') return JSON.stringify(clients);
    if (args[0] === 'monitors') return JSON.stringify([{ name: 'A', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }]);
    const f = /focus\(\{window="address:(0x\w+)"\}\)/.exec(args[1]);
    if (f) st.active = focusTo ?? f[1];
    return 'ok';
  };
  return { st, exec };
}
const wtyped = (st) => st.calls.filter((c) => c.startsWith('wtype'));

test('user desktop: text is never typed when the target window did not take the focus', async () => {
  // A dialog takes the focus instead of the terminal the agent clicked.
  const { st, exec } = fakeHypr({ focusTo: '0xc' });
  const desk = new Desk({ runtime: tmp(), exec });
  desk.target = '0xb';
  await assert.rejects(desk.type('user', 'rm -rf build'), /lost the focus, so nothing was typed/);
  assert.deepEqual(wtyped(st), []);
  // The fallback key path (wtype after a focus) checks the same.
  await assert.rejects(desk.key('user', 'altgr+e'), /lost the focus/);
  assert.deepEqual(wtyped(st), []);
});

test('user desktop: text is never typed when the user focus moved away during the glide', async () => {
  const { st, exec } = fakeHypr();
  const desk = new Desk({ runtime: tmp(), exec });
  // No target: the user's focused window 0xa. The user switches to 0xb (keyboard) while the agent cursor glides.
  const glide = desk.glide.bind(desk);
  desk.glide = async (...a) => { const r = await glide(...a); st.active = '0xb'; return r; };
  await assert.rejects(desk.type('user', 'hello'), /lost the focus/);
  assert.deepEqual(wtyped(st), []);
  // The focus stays: the text goes, once.
  desk.glide = glide;
  st.active = '0xa';
  await desk.type('user', 'hello');
  assert.deepEqual(wtyped(st), ['wtype -s 80 -- hello']);
});

test('findText: two calls at once each read their own image', async () => {
  const runtime = tmp();
  const seen = [];
  const exec = async (cmd, args) => {
    if (cmd === 'grim') return Buffer.from('png');
    if (cmd === 'tesseract') {
      await new Promise((r) => setTimeout(r, 30));
      if (!fs.existsSync(args[0])) throw new Error('tesseract failed: cannot read input file');
      seen.push(args[0]);
      return 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t10\t10\t40\t20\t90\tSave\n';
    }
    return '';
  };
  const desk = new Desk({ runtime, exec });
  const [a, b] = await Promise.all([desk.findText('user', 'save'), desk.findText('user', 'save')]);
  assert.deepEqual(a, [{ x: 15, y: 10, text: 'Save' }]);
  assert.deepEqual(b, a);
  assert.equal(new Set(seen).size, 2);
  assert.deepEqual(fs.readdirSync(runtime).filter((n) => n.startsWith('find-')), [], 'no image is left');
});

test('Screen: a frame whose screenshot failed was not seen, so the next call sends it', async () => {
  const ppm = (v) => Buffer.concat([Buffer.from('P6\n320 180\n255\n'), Buffer.alloc(320 * 180 * 3, v)]);
  let fail = false, current = ppm(10);
  const desk = {
    size: async () => ({ w: 1920, h: 1080 }),
    env: () => ({}),
    exec: async () => current,
    screenshot: async () => { if (fail) throw new Error('grim failed: busy'); return Buffer.from('jpg'); },
  };
  const s = new Screen({ desk });
  assert.equal((await s.frame('own')).sent, true);
  current = ppm(200);
  fail = true;
  await assert.rejects(s.frame('own'), /grim failed/);
  fail = false;
  const f = await s.frame('own');
  assert.equal(f.sent, true, 'the change the model never saw is sent');
  assert.equal(f.seq, 2);
  assert.equal((await s.frame('own')).sent, false);
});

// A fake page whose CDP answers the guard but never settles the script's promise.
function hungPage() {
  const st = { detached: false, sent: [] };
  const cdp = {
    send: async (method, params) => {
      st.sent.push(method);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate' && params.expression === EVAL_GUARD) return { result: {} };
      return new Promise(() => {});
    },
    detach: async () => { st.detached = true; },
  };
  return { st, page: { context: () => ({ newCDPSession: async () => cdp }) } };
}

test('web_eval: a script whose promise never settles ends with an error in time and frees its CDP session', async () => {
  const { st, page } = hungPage();
  const t0 = Date.now();
  await assert.rejects(evalIsolated(page, 'new Promise(() => {})', { ms: 200 }), /did not finish within 0.2 s/);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(st.detached, true);
  assert.ok(st.sent.includes('Runtime.evaluate'));
  // timed: the value when it comes first, the error otherwise; bad input is passed through.
  assert.equal(await timed(Promise.resolve(5), 100), 5);
  await assert.rejects(timed(Promise.reject(new Error('own')), 100), /own/);
  await assert.rejects(timed(new Promise(() => {}), 20, 'slow'), /slow/);
});

test('web_press on a page that does not answer: the safety check asks in 3 s, it does not hang the turn', { timeout: 15000 }, async () => {
  const gate = new Gate({ timeoutMs: 5000 }), release = useGate(gate);
  const asked = [];
  gate.on('request', (q) => { asked.push(q); setImmediate(() => gate.answer(q.id, false)); });
  let pressed = 0;
  const page = { url: () => 'https://bank.example/login', evaluate: () => new Promise(() => {}) };
  const web = { page: async () => page, press: async () => { pressed++; return 'snap'; } };
  try {
    const tool = toolDefinitions({ desk: { stateDir: tmp() }, web }).find((x) => x.name === 'web_press');
    const t0 = Date.now();
    const out = await tool.handler({ key: 'Enter', desktop: 'user' }, {});
    assert.ok(Date.now() - t0 < 6000);
    assert.equal(out.isError, true);
    assert.equal(asked.length, 1);
    assert.match(asked[0].text, /focused element could not be read/);
    assert.equal(pressed, 0);
  } finally { release(); }
});
