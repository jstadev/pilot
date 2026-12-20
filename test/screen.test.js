import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChangeGate, Screen, THUMB, diffScore, fitSize, parsePpm, thumbnail } from '../src/screen.js';
import { createTools } from '../src/tools.js';

// A binary PPM of w x h, gray value v, with an optional dark box (x, y, size).
function ppm(w, h, v = 200, box = null) {
  const head = Buffer.from(`P6\n# grim\n${w} ${h}\n255\n`, 'latin1');
  const px = Buffer.alloc(w * h * 3, v);
  if (box) {
    for (let y = box.y; y < box.y + box.s; y++) for (let x = box.x; x < box.x + box.s; x++) px.fill(0, (y * w + x) * 3, (y * w + x) * 3 + 3);
  }
  return Buffer.concat([head, px]);
}

test('fitSize caps the long edge, keeps the aspect and never upscales', () => {
  assert.deepEqual(fitSize(1920, 1080, 1280), { w: 1280, h: 720, scale: 1280 / 1920 });
  assert.deepEqual(fitSize(1080, 1920, 1280), { w: 720, h: 1280, scale: 1280 / 1920 });
  assert.deepEqual(fitSize(800, 600, 1280), { w: 800, h: 600, scale: 1 });
});

test('PPM: real header with a comment parses; bad, huge or cut images throw', () => {
  const p = parsePpm(ppm(4, 3, 7));
  assert.deepEqual([p.w, p.h, p.ch, p.data.length, p.data[0]], [4, 3, 3, 36, 7]);
  assert.throws(() => parsePpm(Buffer.from('P5\n4 3\n255\n')), /Not a PPM/);
  assert.throws(() => parsePpm(Buffer.from('P6\n99999 3\n255\n')), /Not a PPM/);
  assert.throws(() => parsePpm(Buffer.from('P6\n4 3\n65535\n')), /Not a PPM/);
  assert.throws(() => parsePpm(ppm(4, 3).subarray(0, 30)), /cut off/);
  assert.throws(() => parsePpm('P6 1 1 255 abc'), /Not a PPM/);
});

test('thumbnail: box average to 160x100 gray for 3 and 4 channels', () => {
  const t = thumbnail(parsePpm(ppm(320, 200, 90)));
  assert.equal(t.length, THUMB.w * THUMB.h);
  assert.ok(t.every((v) => v === 90));
  const bgra = { data: Buffer.alloc(64 * 40 * 4, 30), w: 64, h: 40, ch: 4 };
  assert.ok(thumbnail(bgra).every((v) => v === 30));
});

test('gate: first frame kept, same frame not, a small change counts, heartbeat sends an old view again', () => {
  const g = new ChangeGate({ heartbeatMs: 1000 });
  const a = thumbnail(parsePpm(ppm(320, 200)));
  // A 12 px box on 320x200 is a check mark on a real screen: the mean barely moves, one thumbnail pixel does.
  const b = thumbnail(parsePpm(ppm(320, 200, 200, { x: 100, y: 100, s: 12 })));
  assert.ok(diffScore(a, b).mean < 1.5 && diffScore(a, b).max >= 24);
  assert.deepEqual(diffScore(null, a), { mean: 255, max: 255 });
  assert.equal(g.check(a, 0).keep, true);
  assert.deepEqual(g.check(a, 100), { keep: false, changed: false, score: { mean: 0, max: 0 } });
  assert.equal(g.check(b, 200).changed, true);
  assert.equal(g.check(b, 300).keep, false);
  assert.equal(g.check(b, 1300).keep, true);
});

// A Linux desk with a scripted screen: grim gives the PPM of the current screen, screenshot a JPEG stand-in.
function linuxDesk() {
  const desk = {
    current: ppm(320, 180),
    grabs: [],
    shots: [],
    size: async () => ({ w: 1920, h: 1080 }),
    env: (d) => ({ D: d }),
    exec: async (cmd, argv, opts) => { desk.grabs.push([cmd, argv, opts]); return desk.current; },
    screenshot: async (d, o) => { desk.shots.push([d, o]); return Buffer.from('jpeg-bytes'); },
  };
  return desk;
}

test('Screen: a still screen sends one frame, a change or force sends the next; the gate grab is a small PPM', async () => {
  let now = Date.parse('2026-12-16T23:00:00Z');
  const desk = linuxDesk();
  const s = new Screen({ desk, now: () => now });
  const f1 = await s.frame('own');
  assert.equal(f1.sent, true);
  assert.equal(f1.at, '2026-12-16T23:00:00.000Z');
  assert.deepEqual(f1.image, { jpg: Buffer.from('jpeg-bytes'), w: 1280, h: 720, scale: 1280 / 1920 });
  assert.deepEqual(desk.grabs[0].slice(0, 2), ['grim', ['-t', 'ppm', '-s', '0.1667', '-']]);
  assert.deepEqual(desk.grabs[0][2], { env: { D: 'own' }, binary: true });
  assert.deepEqual(desk.shots[0], ['own', { scale: 1280 / 1920, quality: 70 }]);
  now += 1000;
  const f2 = await s.frame('own');
  assert.deepEqual([f2.sent, f2.seq, f2.at, f2.image], [false, 1, f1.at, undefined]);
  assert.equal(desk.shots.length, 1);
  desk.current = ppm(320, 180, 200, { x: 50, y: 50, s: 10 });
  now += 1000;
  const f3 = await s.frame('own');
  assert.deepEqual([f3.sent, f3.changed, f3.seq], [true, true, 2]);
  const f4 = await s.frame('own', { force: true });
  assert.deepEqual([f4.sent, f4.changed, f4.seq], [true, false, 3]);
  // Each desktop has its own gate.
  assert.equal((await s.frame('user')).sent, true);
  desk.current = Buffer.from('not an image');
  await assert.rejects(s.frame('own'), /Not a PPM/);
});

test('Screen on Windows and macOS: one nut-js grab (BGRA) feeds the gate, the permission check runs first', async () => {
  const order = [];
  const img = { data: Buffer.alloc(200 * 100 * 4, 50), width: 200, height: 100, channels: 4 };
  const desk = {
    check: (d) => { if (d === 'own') throw new Error('no own'); },
    access: async (k) => order.push(`access ${k}`),
    nut: async () => ({ screen: { grab: async () => { order.push('grab'); return img; } } }),
    size: async () => ({ w: 1000, h: 500 }),
    screenshot: async () => { order.push('jpeg'); return Buffer.from('j'); },
  };
  const s = new Screen({ desk });
  assert.equal((await s.frame('user')).sent, true);
  assert.equal((await s.frame('user')).sent, false);
  assert.deepEqual(order, ['access screen', 'grab', 'jpeg', 'access screen', 'grab']);
  await assert.rejects(s.frame('own'), /no own/);
});

test('screen_frame tool: image with timestamp and scale, then a short note while nothing changed; bad input rejected', async () => {
  const desk = linuxDesk();
  const actions = [];
  const tools = createTools({ desk, onAction: (a) => actions.push(a) }).instance._registeredTools;
  const call = async (input) => tools.screen_frame.handler(await tools.screen_frame.inputSchema.parseAsync({ desktop: 'own', ...input }), {});
  const r1 = await call({});
  assert.equal(r1.content[0].type, 'image');
  assert.match(r1.content[1].text, /^Desktop "own" screen 1920x1080\. Frame \d+ at 20\d\d-.*Z\. Image 1280x720 \(scale 0\.6667\)/);
  const r2 = await call({});
  assert.equal(r2.content.length, 1);
  assert.match(r2.content[0].text, /unchanged since frame \d+ at 20\d\d-/);
  assert.equal(actions.at(-1).label, "Look on Pilot's desktop");
  await assert.rejects(tools.screen_frame.inputSchema.parseAsync({ force: 'yes' }));
  await assert.rejects(tools.screen_frame.inputSchema.parseAsync({ desktop: 'mars' }));
});

test('speed: thumbnail and gate of a 320x180 grab take well under a millisecond each', () => {
  const p = parsePpm(ppm(320, 180));
  const g = new ChangeGate();
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) g.check(thumbnail(p), i);
  const ms = (performance.now() - t0) / 200;
  console.log(`thumbnail + gate: ${ms.toFixed(3)} ms per frame`);
  assert.ok(ms < 5);
});
