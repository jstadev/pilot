// Local sessions use Silero and Whisper. Cloud sessions send each part to Pilot Cloud (src/cloud-client.js).
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { LANGS } from './lang/index.js';

// Float samples (-1..1) to 16-bit PCM. A full-scale 1.0 is 32767, not 32768: Int16Array would wrap that to -32768,
// a loud click in the middle of the part.
export const toPcm16 = (samples) =>
  Int16Array.from(samples, (x) => Math.max(-32768, Math.min(32767, Math.round(x * 32768))));

const RATE = 16000, FRAME = 320, BLOCK = 1600, PARALLEL = 4, SPLIT_MS = 7000, QUIET_STOP_MS = 5 * 60000;
export const PAUSE_MS = 700, AGENT_PAUSE_MS = 400;
// After a cloud speech failure, parts skip Pilot Cloud for this long and use local speech.
const CLOUD_PAUSE_MS = 60000;
// The cloud engine without a Pilot Cloud client: the address or the device token is missing.
export const NO_CLOUD = 'Add the Pilot Cloud address and device token in Settings, Pilot Cloud.';
// A tag in agent mode takes the fast path.
const quick = (tag) => tag?.mode === 'agent';
// Early start (agent mode, local speech; after freefall audio/early.py): a request is complete when two live texts in
// the same pause agree and end a sentence (the second decode started in the pause, so it heard every word). It goes out
// as 'early' before the pause ends the part; the final of that part carries it, so the daemon sends the final only when
// the request changed. One live text alone is not enough: on a CPU it comes from a short tail window and differs from
// the final (7 of the 8 natural clips, 2026-12-16).
const EARLY_QUIET_MS = 40;
export const complete = (text) => /[.?!;\u037e…]$/u.test(text) && text.split(/\s+/).length >= 2;
const plainWords = (text) => text.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const sameRequest = (a, b) => plainWords(a) === plainWords(b);
export const CAPTURE = ['pw-record', '--rate', '16000', '--channels', '1', '--format', 's16', '--raw', '-'];

// ---- Pure parts ----

// push(Float32Array at 16 kHz); onChunk({ seq, samples, overlapMs }) per closed part; flush() at the end.
// The parts are contiguous: the VAD only chooses where to cut, so quiet speech that it misjudges still goes out.
// Only silence before the speech of a part leaves, after 1 s.
export function createChunker({ onChunk, detect, onSpeech, silenceMs = PAUSE_MS, maxMs = 25000, splitMs = SPLIT_MS, overlapMs = 300, leadMs = 1000, minSpeechMs = 60 } = {}) {
  const n = (ms) => Math.round(ms / 20);
  let SIL = n(silenceMs);
  const MAX = n(maxMs), OVER = n(overlapMs), LEAD = n(leadMs), MIN = n(minSpeechMs), WIN = n(5000);
  const levels = [];
  let part = new Float32Array(FRAME), fill = 0, seq = 0, quiet = 0, level = -100;
  const open = (frames = [], overlap = 0) => {
    let silent = 0;
    for (let i = frames.length - 1; i >= 0 && !frames[i].v; i--) silent++;
    return { frames, speech: frames.filter((f) => f.v).length, silent, overlap };
  };
  let cur = open();
  const pause = (len) => detect ? SIL : len >= n(12000) ? n(200) : len >= n(6000) ? n(350) : SIL;
  const join = (frames) => {
    const out = new Float32Array(frames.reduce((a, f) => a + f.f.length, 0));
    let o = 0;
    for (const f of frames) { out.set(f.f, o); o += f.f.length; }
    return out;
  };
  // silentMs: how long the part had been quiet when it closed (0 for a cut in the middle of speech): when the speaker stopped.
  const emit = (frames, overlap, silent = 0) => onChunk({ seq: seq++, samples: join(frames), overlapMs: overlap * 20, silentMs: silent * 20 });
  const close = () => {
    if (cur.speech >= MIN) emit(cur.frames, cur.overlap, cur.silent);
    cur = open();
  };
  // A stretch without a pause: cut in the quietest 100 ms of the last 2 s; the next part repeats the last 300 ms.
  const cut = () => {
    const frames = cur.frames, at = quietest(frames.map((f) => 10 ** (f.db / 10)), frames.length - n(2000), frames.length);
    if (cur.speech >= MIN) emit(frames.slice(0, at + 1), cur.overlap);
    cur = open(frames.slice(Math.max(0, at + 1 - OVER)), Math.min(OVER, at + 1));
  };
  // At Stop the last part goes out in pieces of 7 s at most.
  const last = () => {
    if (cur.speech < MIN) return;
    splitQuiet(join(cur.frames), { maxMs: splitMs, overlapMs })
      .forEach((p, i) => onChunk({ seq: seq++, samples: p.samples, overlapMs: i ? p.overlapMs : cur.overlap * 20 }));
  };
  const frame = (f) => {
    let e = 0;
    for (let i = 0; i < f.length; i++) e += f[i] * f[i];
    const db = level = 10 * Math.log10(e / f.length + 1e-12);
    levels.push(db);
    if (levels.length > WIN) levels.shift();
    // The noise floor is the quietest frame of the last 5 s, capped at -40 dBFS: a frame 6 dB above it counts as speech,
    // and a frame over -34 dBFS always does.
    const v = detect ? detect(f) : db > Math.max(Math.min(Math.min(...levels), -40) + 6, -62);
    quiet = v ? 0 : quiet + 1;
    cur.frames.push({ f, db, v });
    if (v) { cur.speech++; cur.silent = 0; } else cur.silent++;
    // A click is not speech: the part waits for real speech again.
    if (cur.speech < MIN && cur.silent >= SIL) cur.speech = 0;
    if (!cur.speech) {
      if (cur.frames.length > LEAD) { cur.frames.shift(); cur.overlap = Math.max(0, cur.overlap - 1); }
      return;
    }
    if (onSpeech && cur.speech >= MIN) {
      onSpeech(cur.streaming ? f : join(cur.frames));
      cur.streaming = true;
    }
    if (cur.silent >= pause(cur.frames.length) && cur.speech >= MIN) close();
    else if (cur.frames.length >= MAX) onSpeech ? close() : cut();
  };
  return {
    push(samples) {
      for (let i = 0; i < samples.length;) {
        const take = Math.min(FRAME - fill, samples.length - i);
        part.set(samples.subarray(i, i + take), fill); fill += take; i += take;
        if (fill === FRAME) { frame(part); part = new Float32Array(FRAME); fill = 0; }
      }
    },
    flush() {
      if (fill) { frame(part.slice(0, fill)); part = new Float32Array(FRAME); fill = 0; }
      if (onSpeech) close(); else last();
      cur = open();
    },
    get seq() { return seq; },
    get level() { return level; },
    get quietMs() { return quiet * 20; },
    get speaking() { return cur.speech >= MIN; },
    set silenceMs(ms) { SIL = n(ms); },
  };
}

// The middle frame of the quietest 100 ms (5 frames) in [from, to) of frame energies: a word gap more often than a
// single quiet frame is.
function quietest(energy, from, to) {
  let at = to - 1, best = Infinity;
  for (let i = Math.max(2, from); i < Math.min(to, energy.length - 2); i++) {
    const e = energy[i - 2] + energy[i - 1] + energy[i] + energy[i + 1] + energy[i + 2];
    if (e < best) { best = e; at = i; }
  }
  return at;
}

// Pieces of maxMs at most, each cut in the quietest 100 ms within 2 s of an even split; a piece after the first repeats
// the last overlapMs of the piece before. Returns [{ samples, overlapMs }].
export function splitQuiet(samples, { maxMs = SPLIT_MS, overlapMs = 300 } = {}) {
  const n = (ms) => Math.round(ms / 20), MAXF = n(maxMs), OVER = n(overlapMs), total = Math.ceil(samples.length / FRAME), energy = new Float64Array(total);
  for (let i = 0; i < samples.length; i++) energy[Math.floor(i / FRAME)] += samples[i] * samples[i];
  const out = [];
  let start = 0, overlap = 0;
  while (total - start > MAXF) {
    const len = total - start, target = start + Math.round(len / Math.ceil(len / MAXF));
    const at = quietest(energy, target - n(2000), Math.min(target + n(2000), start + MAXF));
    out.push({ samples: samples.subarray(start * FRAME, (at + 1) * FRAME), overlapMs: overlap * 20 });
    const next = Math.max(start + 1, at + 1 - OVER);
    overlap = at + 1 - next; start = next;
  }
  out.push({ samples: samples.subarray(start * FRAME), overlapMs: overlap * 20 });
  return out;
}

const words = (s) => s.split(/\s+/).filter(Boolean);
const bare = (w) => w.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
// The part after a hard cut repeats up to 300 ms: drop its first words when they repeat the end of the part before.
export function trimOverlap(prev, next) {
  const a = words(prev), b = words(next);
  for (let k = Math.min(3, a.length, b.length); k > 0; k--) {
    if (a.slice(-k).every((w, i) => bare(w) && bare(w) === bare(b[i]))) return b.slice(k).join(' ');
  }
  const last = bare(a.at(-1) || ''), first = bare(b[0] || '');
  return first.length >= 2 && last.length > first.length && last.endsWith(first) ? b.slice(1).join(' ') : next;
}

// Filler sounds in any length: εεε, εμ(μ), χμ(μμ), μμ(μ), αα(α), uh, um, uhm, er, erm, ehm, ahh, hm(m), mmm, and the same
// sounds in Latin letters inside Greek speech (eee, aaa). A lone "α" or "ε" is a word ("α ναι", "ε;") and stays, and so
// does a word in capitals (ΕΕ, AA).
const FILLER = /^(?:ε{2,}μ*|ε+μ+|χ*μ{2,}|χμ+|α{2,}|u+h+m*|u+m+|e+r+m+|e+r|e{2,}h*m*|e+h+m+|a{2,}h*|a+h{2,}|h+m+|m{3,})$/u;
// Short function words that a stutter repeats at once ("το το το"); a repeat of any other word can be meant.
const STUTTER = new Set(('ο η το τα τη την της του των τον τις τους οι ενα μια ενας και να θα με σε στο στα στη στην στον στις στους '
  + 'για απο δεν μη μην που the a an to of and in on at for with i').split(' '));
const END = /[.!?;]$/;
const edge = (w) => /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(w).slice(1);
// A transcript as you mean it: no filler sounds, no stutters of short words, one copy of a phrase said twice at once, no
// pause marks (an ellipsis or a dash), one space between words and none before punctuation (".env" keeps its space). A
// filler drops its comma but leaves a sentence end on the word before it; a sentence that started with a filler starts
// with a capital again.
export function tidy(text) {
  const out = [];
  let cap = false;
  for (const w of String(text || '').replace(/\.{3,}|…/g, ' ').split(/\s+/)) {
    const [lead, core, tail] = edge(w), b = bare(core);
    if (!b) { if (w && !/^[–—-]+$/.test(w)) out.push(w); continue; }
    if (FILLER.test(b) && !/\p{L}[.'’]\p{L}/u.test(core) && !(core.length > 1 && core === core.toUpperCase())) {
      const stop = tail.match(/[.!?;]/)?.[0];
      if (stop && out.length && !END.test(out.at(-1))) out[out.length - 1] = out.at(-1).replace(/[,:]$/, '') + stop;
      if (/^\p{Lu}/u.test(core) && (!out.length || END.test(out.at(-1)))) cap = true;
      continue;
    }
    const prev = out.at(-1);
    if (prev && !lead && STUTTER.has(b) && bare(prev) === b && !edge(prev)[2]) { out[out.length - 1] = prev + tail; continue; }
    out.push(cap ? lead + core.charAt(0).toUpperCase() + core.slice(1) + tail : w);
    cap = false;
  }
  return unrepeat(out.join(' ').replace(/\s+([,.;:!?)\]}»])(?![\p{L}\p{N}])/gu, '$1').replace(/([(\[{«])\s+/g, '$1').replace(/[,:](?=[,.;:!?])/g, '')
    .replace(/^[\s,.;:!?–—-]+/, '').replace(/[\s–—-]+$/, ''));
}

// The repeat rules leave numbers, inline code, URLs and file paths alone.
const CODE = /[\p{N}`/\\@_<>{}[\]|=#$%^&*+~]|\p{L}\.\p{L}|(?:^|[^\p{L}])\.\p{L}/u;
const GAP = /^[,.…–—-]*$/u;
// Whether the k words at `at` repeat the k words before them: the same words without case, accents and punctuation, each
// copy inside one sentence, and only a comma, a full stop, an ellipsis or a dash between them. A full stop counts only after
// a copy that starts its sentence: "Κάνε deploy. Κάνε deploy στο staging" is a restart, "Τρέξε τα tests. Τα tests
// περνάνε" is not.
function again(list, at, k) {
  if (at < k || at + k > list.length || edge(list[at])[0]) return false;
  for (let i = 0; i < k; i++) {
    const a = list[at - k + i], b = list[at + i];
    if (!bare(a) || bare(a) !== bare(b) || CODE.test(a) || CODE.test(b)) return false;
    if (i < k - 1 && /[.!?;:]/.test(edge(a)[2] + edge(b)[2])) return false;
  }
  const gap = edge(list[at - 1])[2];
  return GAP.test(gap) && (!/[.…]/.test(gap) || at === k || END.test(list[at - k - 1]));
}

// A phrase of 2 to 6 words said twice at once stays once: the first copy, with the punctuation after the second.
function unrepeat(text) {
  const out = [];
  for (const w of text.split(' ')) {
    out.push(w);
    for (let k = 2; k <= 6 && 2 * k <= out.length; k++) {
      if (!again(out, out.length - k, k)) continue;
      const at = out.length - k, [lead, core] = edge(out[at - 1]);
      out[at - 1] = lead + core + edge(out.at(-1))[2];
      out.length = at;
      k = 1;
    }
  }
  return out.join(' ');
}

// s16le bytes to samples in -1..1, and back.
export function toFloat(buf) {
  const out = new Float32Array(buf.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2) / 0x8000;
  return out;
}
export function toPcm(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 0x7fff), i * 2);
  return out;
}

// A command as argv: an array, or a string split at spaces (no shell).
const argv = (cmd) => Array.isArray(cmd) ? cmd.map(String) : String(cmd).trim().split(/\s+/);

// ---- The recording ----

// One listen session lives in `me`: its capture child, chunker and parts. After stop() it keeps going until
// its last part has its text, while a new session may already listen.
export class Voice extends EventEmitter {
  // cloud: { stt(pcm: Int16Array, { lang }) -> { text } } for engine "cloud".
  constructor({ lang = 'mix', audioCmd = null, source = 'capture', speech, engine = speech || source === 'push' ? 'local' : 'cloud',
    sttModel = 'auto', model = sttModel, cloud } = {}) {
    super();
    if (!LANGS.has(lang)) throw new Error('Unknown dictation language: ' + lang);
    if (!['capture', 'push'].includes(source)) throw new Error('Unknown audio source.');
    if (!['local', 'cloud'].includes(engine)) throw new Error('Unknown speech engine.');
    Object.assign(this, { lang, source, speech, engine, model, cloud, cmd: audioCmd ? argv(audioCmd) : CAPTURE });
    this.s = null;
    this.busy = new Set();
    this.cloudDownUntil = 0;
    this.shown = 'off';
  }

  get listening() { return !!this.s; }
  get state() { return this.shown; }

  configure({ engine = this.engine, model = this.model } = {}) {
    if (!['local', 'cloud'].includes(engine)) throw new Error('Unknown speech engine.');
    const catalog = this.speech?.models?.list();
    if (typeof model !== 'string' || (catalog && model !== 'auto' && !catalog.some((m) => m.kind === 'stt' && m.id === model))) {
      throw new Error('Unknown speech model.');
    }
    // Never redirect a running microphone to a different engine.
    if (this.s && this.engine !== engine) this.stop({ drop: true });
    this.engine = engine;
    this.model = model;
  }

  // `tag`: any value; each final carries the tag that its part had when it was queued.
  start(tag = null) {
    if (this.s) return;
    const local = this.engine === 'local';
    if (local && !this.speech?.stt?.create) return this.#error('Local speech is unavailable.');
    if (!local && !this.cloud) return this.#error(NO_CLOUD);
    const me = this.s = { local, tag, parts: [], next: 0, inflight: 0, ended: false, child: null,
      block: new Float32Array(BLOCK), fill: 0, odd: null, err: '', prev: null, peak: 0, quiet: 0, calm: null, early: null };
    this.busy.add(me);
    const options = { onChunk: (c) => this.#queue(me, c), silenceMs: quick(tag) ? AGENT_PAUSE_MS : PAUSE_MS };
    if (local) {
      options.onSpeech = (samples) => this.#local(me, samples);
      if (this.speech.stt.createVad) {
        me.waiting = [];
        Object.assign(options, { detect: (frame) => me.detect(frame), leadMs: 320, minSpeechMs: 20, silenceMs: 20 });
      }
    }
    me.chunker = createChunker(options);
    if (me.waiting) this.#detector(me);
    if (me.ended) return;
    if (this.source === 'push') return this.#update();
    let child;
    try { child = me.child = spawn(this.cmd[0], this.cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { this.#error('The microphone did not start: the capture command failed.', 'audio'); return this.#finish(me); }
    child.stdout.on('data', (b) => this.#data(me, b));
    child.stderr.on('data', (b) => { me.err = (me.err + b).slice(-300); });
    child.on('error', () => { me.failed = 'The microphone did not start: the capture command is missing.'; this.#finish(me); });
    child.on('close', (code) => {
      if (!me.stopping && !me.failed && code) me.failed = `The microphone stopped (code ${code}).`;
      this.#finish(me);
    });
    this.#update();
  }

  feed(pcm) {
    if (!(pcm instanceof Int16Array)) throw new TypeError('Expected 16 kHz mono Int16Array audio.');
    if (!pcm.length || this.source !== 'push' || !this.s || this.s.stopping) return;
    this.#data(this.s, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  }

  async #detector(me) {
    try {
      // Load Whisper while the first frames arrive. A slow model must not hold up the level meter.
      const stt = this.speech.stt;
      if (stt.prepare) Promise.resolve(stt.prepare(this.model)).catch((err) => {
        if (!me.ended && !me.dropped) this.#error(err.message);
      });
      me.detect = await stt.createVad();
      if (me.ended) return;
      const waiting = me.waiting;
      me.waiting = null;
      for (const buf of waiting) this.#data(me, buf);
      if (me.finishPending) this.#finish(me);
    } catch (e) {
      me.waiting = null;
      if (me.ended) return;
      this.#error(e.message);
      me.child?.kill('SIGTERM');
      this.#finish(me);
    }
  }

  #local(me, samples) {
    if (me.dropped || me.localError) return;
    try {
      if (!me.rec) {
        const rec = me.rec = this.speech.stt.create({ lang: this.lang, model: this.model });
        me.from = Date.now();
        rec.on('partial', ({ text }) => {
          if (me !== this.s || me.rec !== rec || me.stopping) return;
          const t = tidy(text);
          this.emit('partial', t);
          if (!quick(me.tag) || me.early !== null || me.quiet < EARLY_QUIET_MS) return;
          if (me.calm !== null && sameRequest(me.calm, t) && complete(t)) {
            me.early = t;
            this.emit('early', { text: t, tag: me.tag, at: Date.now() - Math.round(me.quiet), from: me.from });
          } else me.calm = t;
        });
        rec.on('error', (err) => {
          if (me.rec === rec && !me.dropped) this.#error(err.message);
        });
      }
      me.rec.push(toPcm16(samples));
    } catch (e) { me.localError = e; }
  }

  // Parts queued from now on in the session that listens carry this tag. A session that stops keeps its tag.
  retag(tag) {
    if (!this.s || this.s.stopping) return;
    this.s.tag = tag;
    if (!this.s.local) this.s.chunker.silenceMs = quick(tag) ? AGENT_PAUSE_MS : PAUSE_MS;
  }

  // A new language: final requests from now on use it.
  setLang(lang) {
    if (!LANGS.has(lang)) throw new Error('Unknown dictation language: ' + lang);
    this.lang = lang;
  }

  // The mic closes now; the last part still goes out, and its final follows. With `drop`, no further final of this or an
  // older session goes out.
  stop({ drop = false } = {}) {
    if (drop) for (const x of this.busy) x.dropped = true;
    const me = this.s;
    if (!me) return this.#settle();
    me.stopping = true;
    if (!me.child) return this.#finish(me);
    me.child.kill('SIGTERM');
    // pw-record exits at once on SIGTERM; the timer covers a command that ignores it.
    me.stopTimer = setTimeout(() => { me.child?.kill('SIGKILL'); this.#finish(me); }, 600);
  }

  #error(message, source = 'stt') {
    if (this.listenerCount('error')) this.emit('error', message, source);
  }

  #update() {
    const me = this.s;
    const next = me?.chunker.speaking ? 'speech'
      : [...this.busy].some((x) => x.next < x.parts.length) ? 'transcribing'
        : me ? 'ready' : 'off';
    if (next !== this.shown) { this.shown = next; this.emit('state', next); }
  }

  #data(me, buf) {
    if (me.ended) return;
    if (me.waiting) {
      me.queued = (me.queued || 0) + buf.length;
      if (me.queued > RATE * 2 * 25) {
        me.waiting = null;
        this.#error('Speech models are still loading. Start listening again when ready.');
        me.child?.kill('SIGTERM');
        this.#finish(me);
      } else me.waiting.push(Buffer.from(buf));
      return;
    }
    if (me.odd) { buf = Buffer.concat([me.odd, buf]); me.odd = null; }
    if (buf.length & 1) { me.odd = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
    const samples = toFloat(buf);
    const size = me.local ? FRAME : BLOCK;
    for (let i = 0; i < samples.length && !me.ended;) {
      const take = Math.min(size - me.fill, samples.length - i);
      me.block.set(samples.subarray(i, i + take), me.fill); me.fill += take; i += take;
      if (me.fill === size) {
        const block = me.block.subarray(0, size);
        me.block = new Float32Array(size); me.fill = 0;
        this.#block(me, block);
      }
    }
  }

  // Local audio goes in 20 ms frames, cloud audio in 100 ms blocks.
  #block(me, block) {
    me.chunker.push(block);
    let e = 0;
    for (let i = 0; i < block.length; i++) e += block[i] * block[i];
    // Quiet as the recognizer judges it: 20 dB under the recent peak and under -46 dBFS.
    const energy = e / block.length;
    me.peak = Math.max(energy, me.peak * 0.96);
    me.quiet = me.peak > 0 && energy < Math.min(me.peak / 100, (160 / 0x8000) ** 2) ? me.quiet + block.length / 16 : 0;
    if (!me.quiet) me.calm = null;
    // At most 10 per second, also when a capture command delivers faster than real time.
    const now = Date.now();
    if (now - (me.levelAt || 0) >= 100) { me.levelAt = now; this.emit('level', Math.round(Math.sqrt(e / block.length) * 1e4) / 1e4); }
    if (me.chunker.quietMs > QUIET_STOP_MS && !me.stopping) {
      this.#error('Listening stopped after 5 minutes without speech.', 'audio');
      this.stop();
    }
    this.#update();
  }

  // The capture ended (stop, end of input or a failure): the last part goes out in pieces of 7 s at most.
  #finish(me) {
    if (me.ended) return;
    if (me.waiting && me.queued && !me.dropped) { me.finishPending = true; return; }
    me.ended = true;
    me.waiting = null;
    clearTimeout(me.stopTimer);
    if (this.s === me) this.s = null;
    if (me.failed) this.#error(me.failed + (me.err.trim() ? ' ' + me.err.trim().split('\n').pop().slice(0, 120) : ''), 'audio');
    if (me.fill) this.#block(me, me.block.slice(0, me.fill));
    me.fill = 0;
    me.chunker.flush();
    this.#settle(); this.#update();
  }

  // ---- Final text per part ----

  #queue(me, c) {
    // at: when the speaker stopped; from: when the speech of the part began.
    const part = { tag: me.tag, seq: c.seq, at: Date.now() - (c.silentMs || 0), from: Date.now() - Math.round(c.samples.length / 16), samples: c.samples, overlap: c.overlapMs > 0, status: 'wait', tries: 0, text: '', engine: null };
    me.parts.push(part);
    if (me.local) {
      const rec = me.rec;
      me.rec = null;
      part.samples = null;
      part.from = me.from ?? part.from;
      me.from = null;
      part.early = me.early;
      me.early = me.calm = null;
      if (me.dropped) return;
      part.status = 'send';
      const failed = (err) => {
        if (part.status !== 'send') return;
        part.status = 'fail'; part.error = err.message;
        this.#settle();
      };
      if (me.localError) {
        const error = me.localError;
        me.localError = null;
        return failed(error);
      }
      rec.once('error', failed);
      rec.once('final', ({ text, lang: heard }) => {
        if (part.status !== 'send') return;
        this.#got(part, tidy(text), 'local', heard);
        this.#settle();
      });
      try { Promise.resolve(rec.end()).catch(failed); } catch (e) { failed(e); }
      return;
    }
    this.#pump(me);
  }

  #pump(me) {
    if (me.dropped) return;
    for (const p of me.parts) {
      if (me.inflight >= PARALLEL) return;
      if (p.status === 'wait') this.#send(me, p);
    }
  }

  async #send(me, p) {
    p.status = 'send'; p.tries++; me.inflight++;
    let res = null, err = null;
    try {
      if (!this.cloud) throw new Error(NO_CLOUD);
      // Pilot Cloud failed a moment ago (quota, key, network): go straight to local speech for a minute.
      if (Date.now() < this.cloudDownUntil && this.speech?.stt?.create) throw Object.assign(new Error('Pilot Cloud is down.'), { status: 503 });
      const pcm = toPcm(p.samples);
      res = await this.cloud.stt(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2), { lang: this.lang });
    } catch (e) { err = e; }
    me.inflight--;
    if (p.status === 'ok') return this.#pump(me);
    if (res) this.#got(p, tidy(res.text), 'cloud');
    else if (p.tries < 2 && (!err.status || err.status === 429 || (err.status >= 500 && err.status !== 503))) {
      p.status = 'retry';
      setTimeout(() => { if (p.status === 'retry') { p.status = 'wait'; this.#pump(me); } }, err.status === 429 ? 2000 : 700);
    } else if (this.speech?.stt?.create && p.samples) {
      // Cloud speech failed for good: this part goes to local speech, so no word is lost.
      this.cloudDownUntil = Date.now() + CLOUD_PAUSE_MS;
      p.status = 'send';
      try {
        const { text, lang } = await this.#localPart(p.samples);
        if (p.status === 'send') this.#got(p, tidy(text), 'local', lang);
      } catch (e) {
        if (p.status === 'send') Object.assign(p, { status: 'fail', error: err.message + ' Local speech failed too: ' + e.message });
      }
    } else {
      p.status = 'fail';
      p.error = err.message;
    }
    this.#pump(me); this.#settle();
  }

  // One part through a new local recognizer: resolves its final text.
  #localPart(samples) {
    return new Promise((resolve, reject) => {
      const rec = this.speech.stt.create({ lang: this.lang, model: this.model });
      rec.once('error', reject);
      rec.once('final', ({ text, lang }) => resolve({ text, lang }));
      try { rec.push(toPcm16(samples)); Promise.resolve(rec.end()).catch(reject); } catch (e) { reject(e); }
    });
  }

  // lang: the language the local engine heard in this part (auto detection), else none.
  #got(p, text, engine, lang = null) {
    Object.assign(p, { status: 'ok', text, engine, samples: null, heard: typeof lang === 'string' && /^[a-z]{2,3}$/.test(lang) ? lang : null });
  }

  // Finals go out strictly in part order: a part waits for the parts before it, also for those of older sessions.
  #settle() {
    for (const x of this.busy) {
      if (x.dropped) x.next = x.parts.length;
      for (let p = x.parts[x.next]; p && (p.status === 'ok' || p.status === 'fail'); p = x.parts[x.next]) {
        x.next++;
        if (p.status === 'fail') { this.#error('A part did not transcribe. ' + p.error, 'stt'); continue; }
        const text = (p.overlap && x.prev !== null ? trimOverlap(x.prev, p.text) : p.text).trim();
        x.prev = p.text;
        if (text) this.emit('final', { text, engine: p.engine, tag: p.tag, at: p.at, from: p.from, ...(p.heard ? { lang: p.heard } : {}), ...(p.early ? { early: p.early } : {}) });
      }
      if (!x.ended || x.next < x.parts.length) break;
      this.busy.delete(x);
    }
    this.#update();
  }
}
