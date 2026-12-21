// Pure helpers of the app UI: popup timing, hotkey text, microphone frames. The renderer and the tests load this file.

export const FRAME = 320; // 20 ms of 16 kHz audio per frame to the main process

// An answer stays popupSeconds from the moment it shows, and 1 s more per 15 words (SPEC.md Popups).
export const answerMs = (text, seconds) => Math.round((seconds + (String(text).trim().split(/\s+/).filter(Boolean).length / 15)) * 1000);
// The popup window for the popupScale setting: its box (at scale 1) is 536 by 260 px; the text grows with it.
export const popupSize = (scale) => ({ width: Math.round(536 * scale), height: Math.round(260 * scale) });

// The typing effect of the answer popup and of the result card (SPEC.md "The app window"): the words of a text each with
// the space after it, the whole effect 28 ms per word and at most 1.2 s, and how many words show after `elapsed` ms.
export const words = (text) => String(text).match(/\S+\s*/g) ?? [];
export const typingMs = (count) => Math.min(1200, count * 28);
export const shownWords = (elapsed, count) => (count === 0 ? 0 : Math.min(count, Math.ceil(elapsed / (typingMs(count) / count)) || 1));

// The live capsules: the next value of the spoken language (Greek, Greek and English, Auto in turn; any other value goes to
// Greek first) and the popup size in steps of 0.1 between 0.8 and 2.0.
export const nextLang = (lang) => (lang === 'el' ? 'mix' : lang === 'mix' ? 'auto' : 'el');
export const stepScale = (scale, d) => Math.max(0.8, Math.min(2.0, Number((Math.round(scale * 10) / 10 + d / 10).toFixed(1))));

// The agent's name in UI text: the provider the user signed in to, or "the agent" while the settings have no provider.
const PROVIDER_NAMES = { claude: 'Claude', codex: 'ChatGPT' };
export const providerName = (values) => PROVIDER_NAMES[values?.provider] ?? null;

// The groups of the provider picker, in order, and the group of one catalog entry (src/providers/catalog.js).
export const PROVIDER_GROUPS = ['subscription', 'cloud', 'local', 'other'];
export const providerGroup = (p) => (p.kind !== 'compat' ? 'subscription' : p.id === 'custom' ? 'other' : p.local ? 'local' : 'cloud');

// A model id as src/settings.js takes it for the OpenAI-compatible providers.
export const MODEL_ID = /^[A-Za-z0-9._:/@+-]{1,200}$/;

// The settings rows that show first; "Advanced settings" shows every other row, and a search shows all rows. The same
// list as BASIC in shell/SettingsEvent.js (a QML library, which cannot import this file); a test checks that they match.
export const BASIC = ['provider', 'providerKey', 'baseUrl', 'model', 'mode', 'voiceReply', 'lang', 'micDevice', 'keys.talk', 'keys.dictate', 'theme'];
export const basic = (key) => BASIC.includes(key);

// The failure text of a provider call -> the kind that the UI says in plain words, or null (the UI shows the text as
// it came). The engine and the servers write these texts in English.
export function providerError(text) {
  if (typeof text !== 'string') return null;
  if (/cannot use tools|does not support tools|tool(s| calling)? (is |are )?not supported/i.test(text)) return 'noTools';
  if (/no (api )?key|key is missing|missing (api )?key/i.test(text)) return 'noKey';
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid.{0,20}(api )?key|wrong key|incorrect.{0,20}key/i.test(text)) return 'wrongKey';
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|not running|does not answer|timed? ?out|unreachable/i.test(text)) return 'offline';
  return null;
}

// Events that say the agent is not signed in. The UI shows the sign-in step instead of
// the raw text. A "401" counts only in a failure; an answer may talk about HTTP codes.
const NOT_SIGNED_IN = /not logged in|not signed in|please run \/login|authentication_error|invalid api key|oauth token (has )?expired/i;
export function needsSignIn(ev) {
  const failed = (ev.ev === 'error' && ev.source === 'agent') || (ev.ev === 'done' && !ev.ok) || (ev.ev === 'log' && ev.kind === 'error');
  const said = ev.ev === 'agent_text' || (ev.ev === 'done' && ev.ok) || (ev.ev === 'log' && ev.kind === 'claude');
  const text = ev.message ?? ev.summary ?? ev.text;
  if (typeof text !== 'string' || !(failed || said)) return false;
  return NOT_SIGNED_IN.test(text) || (failed && /\b401\b/.test(text));
}

// KeyboardEvent.code -> a key name of the settings table (SPEC.md v0.3), or null.
const CODES = {
  Space: 'SPACE', Enter: 'RETURN', Escape: 'ESCAPE', Tab: 'TAB', Backspace: 'BACKSPACE', Backquote: 'GRAVE', Minus: 'MINUS',
  Equal: 'EQUAL', Comma: 'COMMA', Period: 'PERIOD', Slash: 'SLASH', Semicolon: 'SEMICOLON', Quote: 'APOSTROPHE',
  Backslash: 'BACKSLASH', BracketLeft: 'BRACKETLEFT', BracketRight: 'BRACKETRIGHT', Insert: 'INSERT', Delete: 'DELETE',
  Home: 'HOME', End: 'END', PageUp: 'PAGE_UP', PageDown: 'PAGE_DOWN', ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT',
  ArrowRight: 'RIGHT',
};
export function keyName(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return CODES[code] ?? null;
}

// A key press -> "SUPER + ALT + T" or null (no mod, or only a mod key so far). The daemon checks the rest.
export function hotkeyFrom(e) {
  const key = keyName(e.code);
  const mods = [e.metaKey && 'SUPER', e.altKey && 'ALT', e.ctrlKey && 'CTRL', e.shiftKey && 'SHIFT'].filter(Boolean);
  return key && mods.length ? [...mods, key].join(' + ') : null;
}

// "SUPER + ALT + SPACE" -> "Super+Alt+Space" for the UI.
export const keyLabel = (k) => k.split(' + ').map((p) => p[0] + p.slice(1).toLowerCase()).join('+');

// Float samples at `rate` -> 16 kHz Int16 frames of FRAME samples. push() returns the full frames; the rest waits.
export function framer(rate) {
  const step = rate / 16000;
  let rest = new Float32Array(0), frac = 0, out = new Int16Array(FRAME), fill = 0;
  return {
    push(input) {
      const s = new Float32Array(rest.length + input.length);
      s.set(rest);
      s.set(input, rest.length);
      const frames = [];
      let pos = frac;
      // Each output sample is the mean of the input samples it covers (a box filter against aliasing).
      for (; pos + step <= s.length; pos += step) {
        const from = Math.floor(pos), to = Math.max(from + 1, Math.floor(pos + step));
        let sum = 0;
        for (let i = from; i < to; i++) sum += s[i];
        const v = Math.max(-1, Math.min(1, sum / (to - from)));
        out[fill++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (fill === FRAME) { frames.push(out); out = new Int16Array(FRAME); fill = 0; }
      }
      rest = s.slice(Math.floor(pos));
      frac = pos - Math.floor(pos);
      return frames;
    },
  };
}
