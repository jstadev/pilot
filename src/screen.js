// Screen: a downscaled frame of a desktop for the model, sent only when the screen changed since the last frame of
// that desktop. A small gray thumbnail decides (one tiny grab, no JPEG work); an unchanged screen costs no image tokens.
// Ported from freefall (MIT) src/freefall/capture/gate.py: thumbnail, mean difference, threshold, heartbeat.
// Added: the largest single thumbnail pixel difference also counts, so a small change (a check mark, one word) in
// a still screen is not lost in the mean.

export const THUMB = Object.freeze({ w: 160, h: 100 });
export const MAX_EDGE = 1280;

// Size with the long edge capped at maxEdge, aspect kept, never upscaled.
export function fitSize(w, h, maxEdge = MAX_EDGE) {
  const long = Math.max(w, h);
  if (long <= maxEdge) return { w, h, scale: 1 };
  const s = maxEdge / long;
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)), scale: s };
}

// Binary PPM (P6, maxval 255), as grim -t ppm writes it -> { data, w, h, ch: 3 }.
export function parsePpm(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('Not a PPM image.');
  let i = 0;
  const token = () => {
    for (;;) {
      while (i < buf.length && /\s/.test(String.fromCharCode(buf[i]))) i++;
      if (buf[i] !== 0x23) break;                      // # comment to the end of the line
      while (i < buf.length && buf[i] !== 0x0a) i++;
    }
    const start = i;
    while (i < buf.length && !/\s/.test(String.fromCharCode(buf[i]))) i++;
    return buf.toString('latin1', start, i);
  };
  const magic = token(), w = Number(token()), h = Number(token()), max = Number(token());
  if (magic !== 'P6' || !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 16384 || h > 16384 || max !== 255) {
    throw new Error('Not a PPM image.');
  }
  i++;                                                 // the one whitespace byte after maxval
  if (buf.length - i < w * h * 3) throw new Error('The PPM image is cut off.');
  return { data: buf.subarray(i, i + w * h * 3), w, h, ch: 3 };
}

// Raw pixels (3 or 4 channels, any channel order) -> THUMB.w x THUMB.h gray, by box average.
export function thumbnail({ data, w, h, ch }) {
  const out = new Uint8Array(THUMB.w * THUMB.h);
  for (let ty = 0; ty < THUMB.h; ty++) {
    const y0 = Math.floor((ty * h) / THUMB.h), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / THUMB.h));
    for (let tx = 0; tx < THUMB.w; tx++) {
      const x0 = Math.floor((tx * w) / THUMB.w), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / THUMB.w));
      let sum = 0, n = 0;
      for (let y = y0; y < y1 && y < h; y++) {
        let p = (y * w + x0) * ch;
        for (let x = x0; x < x1 && x < w; x++, p += ch) { sum += data[p] + data[p + 1] + data[p + 2]; n++; }
      }
      out[ty * THUMB.w + tx] = n ? Math.round(sum / (3 * n)) : 0;
    }
  }
  return out;
}

// Mean and largest absolute difference of two thumbnails, 0..255. No earlier thumbnail -> 255.
export function diffScore(a, b) {
  if (!a) return { mean: 255, max: 255 };
  let sum = 0, max = 0;
  for (let i = 0; i < b.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d > max) max = d;
  }
  return { mean: sum / b.length, max };
}

// Keep a frame when it differs enough from the last kept one, or when heartbeatMs passed since, so the model never
// works from a view that is too old.
export class ChangeGate {
  constructor({ threshold = 1.5, pixel = 24, heartbeatMs = 30000 } = {}) {
    this.threshold = threshold;
    this.pixel = pixel;
    this.heartbeatMs = heartbeatMs;
    this.last = null;
    this.lastKept = null;
  }

  check(thumb, t) {
    const score = diffScore(this.last, thumb);
    const changed = score.mean >= this.threshold || score.max >= this.pixel;
    const heartbeat = this.lastKept === null || t - this.lastKept >= this.heartbeatMs;
    const keep = changed || heartbeat;
    if (keep) {
      this.last = thumb;
      this.lastKept = t;
    }
    return { keep, changed, score };
  }
}

// Frames of a desk's desktops. now: the clock (tests pass one).
export class Screen {
  constructor({ desk, now = Date.now, maxEdge = MAX_EDGE, quality = 70 } = {}) {
    this.desk = desk;
    this.now = now;
    this.maxEdge = maxEdge;
    this.quality = quality;
    this.gates = {};              // desktop/monitor -> ChangeGate
    this.kept = {};               // desktop/monitor -> { seq, at } of the last frame sent
    this.seq = 0;
  }

  // The pixels the gate reads. Linux: grim grabs a PPM already shrunk to about twice the thumbnail. Windows and
  // macOS: one nut-js grab (its raw BGRA buffer), or a small capture of one monitor when there are several.
  async pixels(desktop, size, geo, monitor) {
    const d = this.desk;
    if (typeof d.nut === 'function') {
      d.check(desktop);
      // Several monitors: a small capture of the one that is asked for. One monitor: the nut-js grab below.
      const part = await d.thumbPixels?.(desktop, monitor);
      if (part) return part;
      await d.access?.('screen');
      const img = await (await d.nut()).screen.grab();
      return { data: img.data, w: img.width, h: img.height, ch: img.channels ?? 4 };
    }
    const s = Math.min(1, (THUMB.w * 2) / size.w);
    return parsePpm(await d.exec('grim', ['-t', 'ppm', '-s', s.toFixed(4), ...(geo ? ['-g', geo] : []), '-'], { env: d.env(desktop), binary: true }));
  }

  // { sent, changed, seq, at, score, screen, image? }. image = { jpg, w, h, scale } when sent. force: send anyway.
  // monitor: a monitor name or "all"; none = the main monitor (a desk with no monitors takes the whole screen).
  // screen = { w, h, x, y, monitor }: the size and the place of the part in the agent's pixels.
  async frame(desktop, { force = false, monitor } = {}) {
    const reg = await this.desk.region?.(desktop, monitor);
    const size = reg ? { w: reg.w, h: reg.h, x: reg.x, y: reg.y, monitor: reg.name } : await this.desk.size(desktop);
    const key = reg ? `${desktop}/${reg.name}` : desktop;
    const t = this.now();
    const thumb = thumbnail(await this.pixels(desktop, size, reg?.geo, reg?.name));
    const gate = (this.gates[key] ??= new ChangeGate());
    const before = { last: gate.last, lastKept: gate.lastKept };
    const { keep, changed, score } = gate.check(thumb, t);
    if (!keep && !force) return { sent: false, changed, score, screen: size, ...this.kept[key] };
    if (!keep) { gate.last = thumb; gate.lastKept = t; }
    const fit = fitSize(size.w, size.h, this.maxEdge);
    // A frame that was not taken was never seen: the next call compares with the last frame that was sent.
    const jpg = await this.desk.screenshot(desktop, { scale: fit.scale, quality: this.quality, ...(reg ? { monitor: reg.name } : {}) })
      .catch((e) => { Object.assign(gate, before); throw e; });
    this.kept[key] = { seq: ++this.seq, at: new Date(t).toISOString() };
    return { sent: true, changed, score, screen: size, ...this.kept[key], image: { jpg, w: fit.w, h: fit.h, scale: fit.scale } };
  }
}
