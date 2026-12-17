// Language packs (src/lang): every pack is valid, the matcher reads the instant commands of each language, and the
// dictation cases below are the expected results of src/dictation.js once it takes the packs (dictationRules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CODES, NAMES, validate, pack, instant, isStop, edit, dictationRules } from '../src/lang/index.js';
import { createDictation, dictate } from '../src/dictation.js';

const DIR = new URL('../src/lang/', import.meta.url);

test('every language file is a valid pack, and the list of codes is the list of files', async () => {
  const files = fs.readdirSync(DIR).filter((f) => f !== 'index.js').map((f) => f.replace(/\.js$/, '')).sort();
  assert.deepEqual(files, [...CODES].sort());
  assert.deepEqual(CODES, ['en', 'el', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko']);
  for (const code of CODES) {
    const { default: p } = await import(new URL(`${code}.js`, DIR));
    assert.deepEqual(validate(p, code), [], code);
    assert.ok(pack(code), code);
    assert.equal(NAMES[code], p.name);
  }
  assert.equal(pack('ar').dir, 'rtl');
});

test('validate names each fault of a broken pack', async () => {
  const { default: es } = await import(new URL('es.js', DIR));
  const broken = structuredClone(es);
  delete broken.instant.copy;
  broken.instant.paste = ['pega', 'Pega'];
  broken.instant.cut = ['x\u0007'];
  broken.instant.zoomIn = ['baja'];
  broken.instant.keys = { intro: 'rm -rf' };
  broken.dictation.spoken['¿'] = ['abre interrogación'];
  broken.stop = [];
  const errors = validate(broken, 'es').join('\n');
  for (const part of ['instant.copy must be a non-empty list', 'instant.paste has "Pega" twice', 'instant.cut has a bad phrase',
    'instant.keys has a bad entry "intro"', 'unknown mark "¿"', 'stop must be a non-empty list']) assert.ok(errors.includes(part), part);
  assert.deepEqual(validate(null), ['The pack must be an object.']);
  assert.match(validate({ ...es, code: 'xx' }, 'xx').join(' '), /code "xx"/);
  // One phrase for two commands: "baja" scrolls down and would also zoom in.
  const clash = structuredClone(es);
  clash.instant.zoomIn = ['baja'];
  assert.match(validate(clash, 'es').join(' '), /"baja" is in both zoomIn and scrollDown/);
});

test('bad input gives null or false, never a throw', () => {
  for (const code of [undefined, null, 5, 'xx', '__proto__', 'constructor', 'EN']) assert.equal(pack(code), null);
  for (const text of [undefined, null, 5, {}, 'x'.repeat(501), 'copia\nborra todo', 'copia\0']) assert.equal(instant(text, 'es'), null);
  assert.equal(instant('copia', 'xx'), null);
  assert.equal(instant('   ', 'es'), null);
  assert.equal(instant('¿copia?', 'es'), null); // a question goes to the agent
  assert.equal(isStop(5), false);
  assert.equal(isStop('x'.repeat(101)), false);
  assert.equal(edit(null, 'es'), null);
  assert.equal(edit('borra eso', 'xx'), null);
  assert.equal(dictationRules(['es', 'xx']), null);
  assert.equal(dictationRules([]), null);
});

// [language, utterance, expected] for the five languages of the brief, plus the other scripts.
const INSTANT = [
  ['es', 'copia', { shortcut: 'copy' }], ['es', 'Pégalo.', { shortcut: 'paste' }], ['es', 'nueva pestaña', { shortcut: 'newTab' }],
  ['es', 'cierra la pestaña', { shortcut: 'closeTab' }], ['es', 'Baja un poco', { scroll: 'down', amount: 'little' }],
  ['es', 'sube mucho', { scroll: 'up', amount: 'lot' }], ['es', 'otra vez', { repeat: 1 }], ['es', 'un poco más', { repeat: 0.5 }],
  ['es', 'abre Spotify', { open: 'spotify' }], ['es', 've a wikipedia.org', { go: 'wikipedia.org' }], ['es', 'pulsa intro', { press: 'enter' }],
  ['es', 'escribe Hola Mundo', { type: 'Hola Mundo' }], ['es', 'por favor, recarga la página', { shortcut: 'reload' }],
  ['es', 'abre el correo de Ana', null], ['es', 'copia el archivo en la carpeta', null],

  ['fr', 'copie', { shortcut: 'copy' }], ['fr', 'colle', { shortcut: 'paste' }], ['fr', 'nouvel onglet', { shortcut: 'newTab' }],
  ['fr', "Ferme l'onglet", { shortcut: 'closeTab' }], ['fr', 'descends un peu', { scroll: 'down', amount: 'little' }],
  ['fr', 'remonte beaucoup', { scroll: 'up', amount: 'lot' }], ['fr', 'encore', { repeat: 1 }], ['fr', 'encore un peu', { repeat: 0.5 }],
  ['fr', 'ouvre Firefox', { open: 'firefox' }], ['fr', 'appuie sur entrée', { press: 'enter' }], ['fr', 'écris Bonjour', { type: 'Bonjour' }],
  ['fr', 'va sur youtube.com', { go: 'youtube.com' }], ['fr', "recharge la page s'il te plaît", { shortcut: 'reload' }],
  ['fr', 'écris bonjour à Marie', null],

  ['de', 'kopieren', { shortcut: 'copy' }], ['de', 'einfügen', { shortcut: 'paste' }], ['de', 'neuer Tab', { shortcut: 'newTab' }],
  ['de', 'Tab schließen', { shortcut: 'closeTab' }], ['de', 'runter', { scroll: 'down', amount: 'normal' }],
  ['de', 'ein bisschen runter', { scroll: 'down', amount: 'little' }], ['de', 'nochmal', { repeat: 1 }],
  ['de', 'noch ein bisschen', { repeat: 0.5 }], ['de', 'öffne Spotify', { open: 'spotify' }], ['de', 'drück Strg t', { press: 'ctrl t' }],
  ['de', 'schreib Hallo', { type: 'Hallo' }], ['de', 'bitte neu laden', { shortcut: 'reload' }], ['de', 'geh auf github.com', { go: 'github.com' }],
  ['de', 'öffne die Mail von Anna', null],

  ['it', 'copia', { shortcut: 'copy' }], ['it', 'incolla', { shortcut: 'paste' }], ['it', 'nuova scheda', { shortcut: 'newTab' }],
  ['it', 'chiudi la scheda', { shortcut: 'closeTab' }], ['it', 'scendi un po', { scroll: 'down', amount: 'little' }],
  ['it', 'sali molto', { scroll: 'up', amount: 'lot' }], ['it', 'ancora', { repeat: 1 }], ['it', 'ancora un po', { repeat: 0.5 }],
  ['it', 'apri Spotify', { open: 'spotify' }], ['it', 'premi invio', { press: 'enter' }], ['it', 'scrivi Ciao', { type: 'Ciao' }],
  ['it', 'ricarica la pagina', { shortcut: 'reload' }], ['it', 'vai su github.com', { go: 'github.com' }], ['it', 'vai su', { scroll: 'up', amount: 'normal' }],

  ['pt', 'copia', { shortcut: 'copy' }], ['pt', 'cola', { shortcut: 'paste' }], ['pt', 'nova aba', { shortcut: 'newTab' }],
  ['pt', 'fecha a aba', { shortcut: 'closeTab' }], ['pt', 'desce um pouco', { scroll: 'down', amount: 'little' }],
  ['pt', 'sobe muito', { scroll: 'up', amount: 'lot' }], ['pt', 'de novo', { repeat: 1 }], ['pt', 'mais um pouco', { repeat: 0.5 }],
  ['pt', 'abre o Spotify', { open: 'spotify' }], ['pt', 'aperta enter', { press: 'enter' }], ['pt', 'escreve Olá', { type: 'Olá' }],
  ['pt', 'atualiza a página', { shortcut: 'reload' }], ['pt', 'vai para github.com', { go: 'github.com' }],

  ['tr', "Chrome'u aç", { open: 'chrome' }], ['tr', "YouTube'a git", { go: 'youtube' }], ['tr', 'biraz aşağı', { scroll: 'down', amount: 'little' }],
  ['ja', 'クロームを開いて', { open: 'クローム' }], ['ja', 'こんにちはと入力して', { type: 'こんにちは' }],
  ['ja', 'コピーしてください', { shortcut: 'copy' }], ['ko', '크롬을 열어', { open: '크롬' }], ['ko', '엔터 눌러', { press: 'enter' }],
  ['ko', '조금 내려', { scroll: 'down', amount: 'little' }], ['zh', '打开微信', { open: '微信' }], ['zh', '请复制', { shortcut: 'copy' }],
  ['zh', '稍微往下', { scroll: 'down', amount: 'little' }], ['hi', 'क्रोम खोलो', { open: 'क्रोम' }], ['hi', 'थोड़ा नीचे', { scroll: 'down', amount: 'little' }],
  ['ar', 'افتح كروم', { open: 'كروم' }], ['ar', 'انزل قليلاً', { scroll: 'down', amount: 'little' }], ['ar', 'انسخ', { shortcut: 'copy' }],
  ['ru', 'прокрути вниз', { scroll: 'down', amount: 'normal' }], ['uk', 'нова вкладка', { shortcut: 'newTab' }],
  ['pl', 'otwórz Spotify', { open: 'spotify' }], ['nl', 'nieuw tabblad', { shortcut: 'newTab' }], ['el', 'αντέγραψε το', { shortcut: 'copy' }],
  ['en', 'scroll down a little', { scroll: 'down', amount: 'little' }],
];

test('instant phrases give the command in each language', () => {
  for (const code of ['es', 'fr', 'de', 'it', 'pt']) {
    assert.ok(INSTANT.filter(([c, , want]) => c === code && want).length >= 10, `${code} has 10 instant cases`);
  }
  for (const [code, text, want] of INSTANT) assert.deepEqual(instant(text, code), want, `${code}: ${text}`);
});

test('stop words in any language, as a whole utterance only', () => {
  for (const s of ['Stop!', 'stop stop', 'arrête', 'Para.', 'hör auf', 'fermati', '停', 'やめて', '그만', 'توقف', 'रुको', 'хватит', 'dur', 'por favor, para'])
    assert.equal(isStop(s), true, s);
  for (const s of ['stop the timer', 'para mañana', 'arrête la musique', '', 'copia']) assert.equal(isStop(s), false, s);
});

// What src/dictation.js types for each utterance once it uses dictationRules() for the language. Until it does, a small
// model of its rules below (fillers, spoken marks with the article guard, capitals, the edit commands, and the
// "same word again" and "one short word" corrections) checks the data.
const DICTATION = {
  es: [
    ['hola coma qué tal signo de interrogación', 'hola, qué tal?'], ['eh vale punto nos vemos mañana', 'vale. Nos vemos mañana'],
    ['lista de la compra dos puntos leche', 'lista de la compra: leche'], ['primera línea nueva línea segunda línea', 'primera línea\nSegunda línea'],
    ['fin del correo nuevo párrafo un saludo', 'fin del correo\n\nUn saludo'], ['mmm creo que sí', 'creo que sí'],
    ['Borra eso.', { command: 'erase' }], ['deshacer', { command: 'undo' }], ['qué bien signo de exclamación', 'qué bien!'],
    ['el punto de partida', 'el punto de partida'], ['nos vemos el martes no perdón el miércoles', 'nos vemos el miércoles'],
  ],
  fr: [
    ["bonjour virgule comment ça va point d'interrogation", 'bonjour, comment ça va\u00a0?'], ["euh d'accord point à demain", "d'accord. À demain"],
    ['courses deux points pain', 'courses\u00a0: pain'], ['ligne un à la ligne ligne deux', 'ligne un\nLigne deux'],
    ['merci nouveau paragraphe cordialement', 'merci\n\nCordialement'], ['hum je pense que oui', 'je pense que oui'],
    ['efface ça', { command: 'erase' }], ['annule', { command: 'undo' }], ["super point d'exclamation", 'super\u00a0!'],
    ['le point de départ', 'le point de départ'], ['rendez-vous mardi non pardon mercredi', 'rendez-vous mercredi'],
  ],
  de: [
    ['hallo Komma wie geht es dir Fragezeichen', 'hallo, wie geht es dir?'], ['äh okay Punkt bis morgen', 'okay. Bis morgen'],
    ['Einkauf Doppelpunkt Milch', 'Einkauf: Milch'], ['erste Zeile neue Zeile zweite Zeile', 'erste Zeile\nZweite Zeile'],
    ['danke neuer Absatz viele Grüße', 'danke\n\nViele Grüße'], ['ähm ich glaube ja', 'ich glaube ja'],
    ['lösch das', { command: 'erase' }], ['rückgängig', { command: 'undo' }], ['super Ausrufezeichen', 'super!'],
    ['der Punkt ist wichtig', 'der Punkt ist wichtig'], ['wir treffen uns am Dienstag nein Moment am Mittwoch', 'wir treffen uns am Mittwoch'],
  ],
  it: [
    ['ciao virgola come stai punto interrogativo', 'ciao, come stai?'], ['ehm va bene punto a domani', 'va bene. A domani'],
    ['spesa due punti latte', 'spesa: latte'], ['prima riga a capo seconda riga', 'prima riga\nSeconda riga'],
    ['grazie nuovo paragrafo cordiali saluti', 'grazie\n\nCordiali saluti'], ['mmm penso di sì', 'penso di sì'],
    ['cancella quello', { command: 'erase' }], ['annulla', { command: 'undo' }], ['fantastico punto esclamativo', 'fantastico!'],
    ['il punto di partenza', 'il punto di partenza'], ['ci vediamo martedì anzi mercoledì', 'ci vediamo mercoledì'],
  ],
  pt: [
    ['olá vírgula tudo bem ponto de interrogação', 'olá, tudo bem?'], ['hum certo ponto até amanhã', 'certo. Até amanhã'],
    ['compras dois pontos leite', 'compras: leite'], ['primeira linha nova linha segunda linha', 'primeira linha\nSegunda linha'],
    ['obrigado novo parágrafo abraços', 'obrigado\n\nAbraços'], ['ahn acho que sim', 'acho que sim'],
    ['apaga isso', { command: 'erase' }], ['desfazer', { command: 'undo' }], ['que ótimo ponto de exclamação', 'que ótimo!'],
    ['o ponto de partida', 'o ponto de partida'], ['nos vemos na terça ou melhor na quarta', 'nos vemos na quarta'],
  ],
  // No spaces: the marks are found inside the text and written in the glyphs of the language.
  zh: [
    ['你好逗号我很好句号你呢问号', '你好，我很好。你呢？'], ['嗯，我想去北京换行明天见', '我想去北京\n明天见'], ['这个逗号很重要', '这个逗号很重要'],
    ['太好了感叹号', '太好了！'], ['清单冒号牛奶', '清单：牛奶'], ['第一段新段落第二段', '第一段\n\n第二段'], ['呃 好的', '好的'],
    ['删掉这个', { command: 'erase' }], ['撤销', { command: 'undo' }], ['你好 逗号 世界', '你好，世界'],
  ],
  ja: [
    ['こんにちは読点元気ですかはてな', 'こんにちは、元気ですか？'], ['えーと 今日は 改行 明日', '今日は\n明日'],
    ['てんきがいいです', 'てんきがいいです'], ['いいね まる', 'いいね。'], ['了解句点また明日', '了解。また明日'], ['リスト コロン 牛乳', 'リスト：牛乳'],
    ['消して', { command: 'erase' }], ['元に戻して', { command: 'undo' }], ['すごいびっくりマーク', 'すごい！'], ['うーん そうですね', 'そうですね'],
  ],
};

// The real dictation (src/dictation.js) with the part language: { command } for an edit, else the text.
function model(text, code) {
  const out = dictate(text, { lang: code });
  return out.command ? { command: out.command } : out.text;
}

test('dictation phrases of es, fr, de, it, pt, zh, ja give the expected text through the real dictate()', () => {
  for (const [code, cases] of Object.entries(DICTATION)) {
    assert.ok(cases.length >= 10, `${code} has 10 dictation cases`);
    for (const [text, want] of cases) assert.deepEqual(model(text, code), want, `${code}: ${text}`);
  }
  // The glyphs of Arabic, Hindi and the full-width marks; each language keeps its own fillers ("er" is German "he").
  assert.equal(model('مرحبا فاصلة كيف حالك علامة استفهام', 'ar'), 'مرحبا، كيف حالك؟');
  assert.equal(model('नमस्ते अल्पविराम आप कैसे हैं पूर्ण विराम', 'hi'), 'नमस्ते, आप कैसे हैं।');
  assert.equal(model('er sagt hallo Punkt', 'de'), 'er sagt hallo.');
  assert.equal(model('er I think so period', 'en'), 'I think so.');
  assert.equal(model('ça va?', 'fr'), 'ça va\u00a0?');
  assert.equal(model('voir http://x.fr', 'fr'), 'voir http://x.fr');
  assert.equal(dictate('明天见', { lang: 'zh', before: '你好。' }).text, '明天见');
  assert.equal(dictate('ok', { lang: 'zh', focus: { app: 'thunderbird' } }).text, 'Ok。');
  // An unknown or bad language is Greek and English.
  for (const bad of ['xx', '__proto__', 5, null]) assert.equal(model('hello comma world', bad), 'hello, world');
  assert.equal(edit('Borra eso.', 'es'), 'erase');
  assert.equal(edit('rückgängig', 'de'), 'undo');
  assert.equal(edit('borra eso por favor ahora', 'es'), null);
});

test('the dictation session passes the part language: French marks and Chinese text are typed, a French edit erases', async () => {
  const d = createDictation(), typed = [], pressed = [];
  const run = (text, lang) => d.run(text, { lang, write: async (t) => { typed.push(t); }, press: async (k) => { pressed.push(k.length); } });
  assert.deepEqual(await run('bonjour virgule ça va point d\'interrogation', 'fr'), { typed: 'bonjour, ça va\u00a0?', deleted: '' });
  assert.deepEqual(await run('efface ça', 'fr'), { typed: '', deleted: 'bonjour, ça va\u00a0?' });
  assert.deepEqual(pressed, [16]); // one BackSpace per character typed
  assert.deepEqual(await run('你好逗号世界', 'zh'), { typed: '你好，世界', deleted: '' });
  assert.deepEqual(await run('句号', 'zh'), { typed: '。', deleted: '' });
});

test('dictationRules has the shapes of src/dictation.js, with the marks of each script', () => {
  const r = dictationRules(['ar', 'zh', 'es']);
  assert.ok(r.fillers instanceof Set && r.fillers.has('嗯') && r.fillers.has('eh'));
  assert.ok(r.markers.every((m) => Array.isArray(m) && m.every((w) => typeof w === 'string' && w)));
  assert.ok(r.spoken.every(([ws, what], i) => Array.isArray(ws) && typeof what === 'string' && (i === 0 || r.spoken[i - 1][0].length >= ws.length)));
  assert.equal(r.marks.ar['?'], '؟');
  assert.equal(r.marks.zh['.'], '。');
  assert.ok(r.erase.has('borra_eso'));
});

test('the instant match of a pack is fast', () => {
  const phrases = INSTANT.map(([c, t]) => [c, t]);
  for (const [c, t] of phrases) instant(t, c); // first use builds the tables
  const n = 20000, start = process.hrtime.bigint();
  for (let i = 0; i < n; i++) { const [c, t] = phrases[i % phrases.length]; instant(t, c); }
  const us = Number(process.hrtime.bigint() - start) / 1000 / n;
  console.log(`instant(): ${us.toFixed(2)} µs per utterance over ${n} calls`);
  assert.ok(us < 200, `${us} µs`);
});

test('daemon with lang auto: a part with no heard language uses the Greek and English rules; a heard language uses its pack', async () => {
  const { createDaemon } = await import('../src/main.js');
  const { EventEmitter } = await import('node:events');
  const fsm = await import('node:fs'), osm = await import('node:os'), pathm = await import('node:path');
  const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'pilot-auto-'));
  const typed = [];
  class Desk extends EventEmitter { constructor() { super(); this.os = 'linux'; } typeText(t) { typed.push(t); return Promise.resolve(); } windows() { return Promise.resolve([]); } close() {} }
  class Voice extends EventEmitter { constructor(o) { super(); this.opts = o; this.listening = false; } start() {} stop() {} setLang() {} retag() {} close() {} }
  const d = await createDaemon({ runtime: pathm.join(dir, 'run'), stateDir: dir, settingsFile: pathm.join(dir, 'config.json'),
    Desk, Voice, speech: null, platform: null, bindsFile: null,
    provider: { createAgent: () => Object.assign(new EventEmitter(), { state: 'idle', send() {}, interrupt() {}, close() {} }) } });
  try {
    assert.equal(d.settings.lang, 'auto');
    d.voice.emit('final', { text: 'um hello comma world', engine: 'local', tag: { mode: 'dictate' } });
    d.voice.emit('final', { text: 'bonjour virgule le monde', engine: 'local', tag: { mode: 'dictate' }, lang: 'fr' });
    await new Promise((r) => setTimeout(r, 150));
    assert.match(typed[0], /^hello, world/i);
    assert.match(typed[1], /bonjour, le monde/i);
  } finally { await d.close(); fsm.rmSync(dir, { recursive: true, force: true }); }
});
