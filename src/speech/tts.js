import { join } from 'node:path';
import { LANGS } from '../lang/index.js';
import { helper } from './process.js';

function phonemes(ipa) {
  // Ignore separators and language switches inside mixed text.
  return ipa.replace(/_|\([a-z-]+\)/g, '').split('|').map((s) => s.trim()).filter(Boolean)
    .map((s) => Array.from(s + '.', (c) => c.codePointAt(0)));
}

// The text of "Play sample" in the settings, per language.
export const SAMPLES = {
  en: 'Hello. This is how your answers sound with this voice.',
  el: 'Γεια σας. Έτσι ακούγονται οι απαντήσεις σας με αυτή τη φωνή.',
};

// The voice for a reply: `voice` is "auto", one voice id, or { en, el } (a voice per language). A chosen voice of another
// language does not read this one: then the language gets its best voice (an installed one, else its fallback).
export function pick(list, lang, voice) {
  const want = typeof voice === 'string' ? voice : voice?.[lang] ?? 'auto';
  if (want !== 'auto') {
    const chosen = list.find((v) => v.id === want);
    if (!chosen) throw new Error('Unknown voice.');
    if (chosen.lang === lang) return chosen;
  }
  const own = list.filter((v) => v.lang === lang);
  return own.find((v) => v.installed && v.fallback) ?? own.find((v) => v.installed) ?? own.find((v) => v.fallback) ?? null;
}

export function createTts(sherpa, models, threads) {
  const engines = new Map();
  let phones;
  const voices = () => models.list().filter((m) => m.kind === 'tts')
    .map(({ id, name, lang, region, sex, quality, model, fallback, sizeMb, installed }) => ({ id, name, lang, region, sex, quality, model, fallback, sizeMb, installed }));

  async function load(id) {
    const { model } = voices().find((v) => v.id === id);
    const dir = await models.ensure(id);
    return sherpa.OfflineTts.createAsync({
      model: { vits: { model: join(dir, model), tokens: join(dir, 'tokens.txt') }, numThreads: threads },
      numThreads: threads,
    });
  }

  // `auto` (first run) downloads only the fallback voice of each language; a voice that is not installed and not a
  // fallback stays out until the user downloads it in the settings.
  async function prepare(id) {
    const voice = voices().find((v) => v.id === id);
    if (!voice) throw new Error('Unknown voice.');
    if (!voice.installed && !voice.fallback) return null;
    if (!engines.has(id)) engines.set(id, load(id).catch((err) => { engines.delete(id); throw err; }));
    if (!phones?.connected) {
      phones = helper(new URL('./phonemes.js', import.meta.url));
      phones.ready = phones.call({ text: 'Ready', lang: 'en' });
    }
    const [engine] = await Promise.all([engines.get(id), phones.ready]);
    return engine;
  }

  async function speak(text, { lang = 'mix', voice = 'auto', rate = 1, volume = 1 } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 600 || text.includes('\0')) throw new Error('Provide 1 to 600 characters.');
    if (!LANGS.has(lang) || !Number.isFinite(rate) || rate < 0.8 || rate > 1.5) throw new Error('Invalid speech language or speed.');
    if (!Number.isFinite(volume) || volume < 0.1 || volume > 1) throw new Error('The voice volume must be from 0.1 to 1.0.');
    if (lang === 'mix') lang = /\p{Script=Greek}/u.test(text) ? 'el' : 'en';
    const selected = pick(voices(), lang, voice);
    if (!selected) throw new Error('Unknown voice.');
    const { id } = selected;
    if (!selected.installed && !selected.fallback) throw new Error(`Download the voice ${selected.name} first.`);
    const engine = await prepare(id);
    const phonemeCodepoints = phonemes(await phones.call({ text, lang: selected.lang }));
    if (!phonemeCodepoints.length) throw new Error('There are no words to speak.');
    const audio = await engine.generateAsync({ text, enableExternalBuffer: false, generationConfig: { sid: 0, speed: rate, phonemeCodepoints } });
    if (!audio.samples.length) throw new Error('The voice returned no audio.');
    const pcm = new Int16Array(audio.samples.length);
    const gain = 32767 * volume;
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, audio.samples[i])) * gain);
    return { pcm, rate: audio.sampleRate };
  }
  return { speak, voices, prepare, forget: (id) => engines.delete(id) };
}
