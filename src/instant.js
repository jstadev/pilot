// Instant commands: common spoken commands of agent mode run at once, with no model call.
// A strict grammar for the whole utterance, in Greek and English. Anything that does not match whole returns null and
// goes to the agent as before. A match runs through the safety rules of the agent tools and the platform desk of the
// user's screen, and shows in the feed like an agent action.
// Ported from freefall (MIT): src/freefall/instant.py (grammar, task words, repeat), act/keys.py (spoken key names),
// open_links.py and tlds.py (a bare name opens as a site only when its top-level domain is real).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyArgs } from './desk.js';
import { nutKeys } from './platform/native.js';
import { checkTool } from './safety.js';
import { instant as packInstant, pack } from './lang/index.js';

// A longer utterance is never one command.
const MAX_TEXT = 500;
// "again" and "a little more" repeat the last instant command for this long, and only when nothing went to the agent since.
export const REPEAT_MS = 60000;
// Scroll steps (mouse wheel notches) of "scroll down", "a little", "a lot". 5 is the default of the agent's scroll tool.
const NOTCHES = { normal: 5, little: 2, lot: 15 };
// A miss of "open <app>" reads the app folders again when the list is older than this (an app installed since).
const APPS_STALE_MS = 30000;
const APPS_MAX = 3000;

// ---- Text ----

// Lower case without accents, one space between words: "Άνοιξε  το Firefox" -> "ανοιξε το firefox". Only for matching:
// typed text keeps its own letters.
export const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

// Words before and after a command that do not change it.
const POLITE_HEAD = /^(?:(?:please|hey pilot|pilot|ok pilot|can you|could you|παρακαλ[ωώ]|πιλοτε|πιλότε|μπορε[ιί]ς να)[\s,]+)+/iu;
const POLITE_TAIL = /[\s,]+(?:please|παρακαλ[ωώ])$/iu;
// A word that makes a phrase a task for the agent ("type a reply to Anna", "open the email from Nikos").
// "of" and the Greek genitive name a thing to make ("γράψε περίληψη του άρθρου" is a summary, not those words).
const TASK = /(?:^| )(?:and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if|when|of|και|κι|μετα|σε|στο|στη|στην|στον|στα|στους|στις|απο|για|με|που|οτι|αν|οταν|ωστε|μολις|του|της|των)(?= |$)|[,:;!?"«»“”]/u;
const ARTICLE = /^(?:a|an|the|my|some|this|that|me|him|her|them|us|ενα|μια|ενας|μου|σου|του|της|μας|σας|το|τη|την|τον|τα)(?= |$)/u;

// ---- Keys ----

// Named shortcuts: [label, Linux and Windows combo, macOS combo, Windows combo when it differs].
const SHORTCUTS = {
  copy: ['Copy', 'ctrl+c', 'cmd+c'],
  paste: ['Paste', 'ctrl+v', 'cmd+v'],
  cut: ['Cut', 'ctrl+x', 'cmd+x'],
  undo: ['Undo', 'ctrl+z', 'cmd+z'],
  redo: ['Redo', 'ctrl+shift+z', 'cmd+shift+z', 'ctrl+y'],
  selectAll: ['Select all', 'ctrl+a', 'cmd+a'],
  newTab: ['New tab', 'ctrl+t', 'cmd+t'],
  closeTab: ['Close the tab', 'ctrl+w', 'cmd+w'],
  nextTab: ['Next tab', 'ctrl+tab', 'ctrl+tab'],
  prevTab: ['Previous tab', 'ctrl+shift+tab', 'ctrl+shift+tab'],
  back: ['Back', 'alt+left', 'cmd+left'],
  forward: ['Forward', 'alt+right', 'cmd+right'],
  reload: ['Reload', 'ctrl+r', 'cmd+r'],
  zoomIn: ['Zoom in', 'ctrl+equal', 'cmd+equal'],
  zoomOut: ['Zoom out', 'ctrl+minus', 'cmd+minus'],
  zoomReset: ['Reset the zoom', 'ctrl+0', 'cmd+0'],
  top: ['Go to the top', 'ctrl+home', 'cmd+up'],
  bottom: ['Go to the bottom', 'ctrl+end', 'cmd+down'],
  pageDown: ['Page down', 'pagedown', 'pagedown'],
  pageUp: ['Page up', 'pageup', 'pageup'],
};

// The combo of a named shortcut on an OS ("linux", "win32", "darwin"): Ctrl on Linux and Windows, Cmd on macOS.
export function shortcut(name, system) {
  const [label, other, mac, win] = SHORTCUTS[name];
  return { label, combo: system === 'darwin' ? mac : system === 'win32' && win ? win : other };
}

// True when the desk of that OS can press the combo (the same checks as Desk.key and NativeDesk.key).
function pressable(combo, system) {
  try {
    if (system === 'win32' || system === 'darwin') nutKeys(combo, system);
    else keyArgs(combo);
    return true;
  } catch { return false; }
}

// Spoken key words (folded) -> the names of desk.key. Modifiers apart: "command" is Cmd on macOS and Ctrl elsewhere.
const SPOKEN_MODS = {
  control: 'ctrl', ctrl: 'ctrl', κοντρολ: 'ctrl', shift: 'shift', σιφτ: 'shift', alt: 'alt', αλτ: 'alt', option: 'alt',
  super: 'super', windows: 'super', win: 'super', meta: 'super', command: 'cmd', cmd: 'cmd', κομαντ: 'cmd',
};
const SPOKEN_KEYS = {
  enter: 'enter', return: 'enter', εντερ: 'enter', escape: 'esc', esc: 'esc', εσκειπ: 'esc', tab: 'tab', ταμπ: 'tab',
  space: 'space', spacebar: 'space', κενο: 'space', σπεις: 'space', backspace: 'backspace', delete: 'delete', del: 'delete',
  ντιλιτ: 'delete', up: 'up', down: 'down', left: 'left', right: 'right', πανω: 'up', κατω: 'down', αριστερα: 'left',
  δεξια: 'right', home: 'home', end: 'end', insert: 'insert', pageup: 'pageup', pagedown: 'pagedown',
};

// "control shift t", "ctrl+t", "πάτα enter" (the words after the verb) -> "ctrl+shift+t", or null.
export function spokenCombo(words, system) {
  const list = words.replace(/\b(page) (up|down)\b/g, '$1$2').replace(/\b(?:arrow|key|keys)\b|πληκτρο|πληκτρα|βελακι/g, ' ')
    .split(/[\s+]+|(?<=\S)-(?=\S)/).filter((w) => w && w !== 'plus' && w !== 'συν');
  const mods = [];
  let key = null;
  for (const w of list) {
    const m = SPOKEN_MODS[w];
    if (m && key === null) {
      const real = m === 'cmd' && system !== 'darwin' ? 'ctrl' : m;
      if (mods.includes(real)) return null;
      mods.push(real);
    } else if (key === null && (SPOKEN_KEYS[w] || /^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/.test(w))) key = SPOKEN_KEYS[w] ?? w;
    else return null;
  }
  if (key === null || mods.length > 3) return null;
  const combo = [...mods, key].join('+');
  return pressable(combo, system) ? combo : null;
}

// ---- Sites ----

// Top-level domains of the IANA root zone (version 2026121600, from freefall src/freefall/tlds.py).
// A bare "word.tld" opens as https://word.tld only when the tld is one of these.
const TLDS = new Set((
  'aaa aarp abb abbott abbvie abc able abogado abudhabi ac academy accenture accountant accountants aco actor ad ads ' +
  'adult ae aeg aero aetna af afl africa ag agakhan agency ai aig airbus airforce airtel akdn al alibaba alipay ' +
  'allfinanz allstate ally alsace alstom am amazon americanexpress americanfamily amex amfam amica amsterdam ' +
  'analytics android anquan anz ao aol apartments app apple aq aquarelle ar arab aramco archi army arpa art arte as ' +
  'asda asia associates at athleta attorney au auction audi audible audio auspost author auto autos aw aws ax axa az ' +
  'azure ba baby baidu banamex band bank bar barcelona barclaycard barclays barefoot bargains baseball basketball ' +
  'bauhaus bayern bb bbc bbt bbva bcg bcn bd be beats beauty beer berlin best bestbuy bet bf bg bh bharti bi bible ' +
  'bid bike bing bingo bio biz bj black blackfriday blockbuster blog bloomberg blue bm bms bmw bn bnpparibas bo ' +
  'boats boehringer bofa bom bond boo book booking bosch bostik boston bot boutique box br bradesco bridgestone ' +
  'broadway broker brother brussels bs bt build builders business buy buzz bv bw by bz bzh ca cab cafe cal call ' +
  'calvinklein cam camera camp canon capetown capital capitalone car caravan cards care career careers cars casa ' +
  'case cash casino cat catering catholic cba cbn cbre cc cd center ceo cern cf cfa cfd cg ch chanel channel ' +
  'charity chase chat cheap chintai christmas chrome church ci cipriani circle cisco citadel citi citic city ck cl ' +
  'claims cleaning click clinic clinique clothing cloud club clubmed cm cn co coach codes coffee college cologne ' +
  'com commbank community company compare computer comsec condos construction consulting contact contractors cooking ' +
  'cool coop corsica country coupon coupons courses cpa cr credit creditcard creditunion cricket crown crs cruise ' +
  'cruises cu cuisinella cv cw cx cy cymru cyou cz dad dance data date dating datsun day dclk dds de deal dealer ' +
  'deals degree delivery dell deloitte delta democrat dental dentist desi design dev dhl diamonds diet digital ' +
  'direct directory discount discover dish diy dj dk dm dnp do docs doctor dog domains dot download drive dtv dubai ' +
  'dupont durban dvag dvr dz earth eat ec eco edeka edu education ee eg email emerck energy engineer engineering ' +
  'enterprises epson equipment er ericsson erni es esq estate et eu eurovision eus events exchange expert exposed ' +
  'express extraspace fage fail fairwinds faith family fan fans farm farmers fashion fast fedex feedback ferrari ' +
  'ferrero fi fidelity fido film final finance financial fire firestone firmdale fish fishing fit fitness fj fk ' +
  'flickr flights flir florist flowers fly fm fo foo food football ford forex forsale forum foundation fox fr free ' +
  'fresenius frl frogans frontier ftr fujitsu fun fund furniture futbol fyi ga gal gallery gallo gallup game games ' +
  'gap garden gay gb gbiz gd gdn ge gea gent genting george gf gg ggee gh gi gift gifts gives giving gl glass gle ' +
  'global globo gm gmail gmbh gmo gmx gn godaddy gold goldpoint golf goodyear goog google gop got gov gp gq gr ' +
  'grainger graphics gratis green gripe grocery group gs gt gu gucci guge guide guitars guru gw gy hair hamburg ' +
  'hangout haus hbo hdfc hdfcbank health healthcare help here hermes hiphop hisamitsu hitachi hiv hk hkt hm hn ' +
  'hockey holdings holiday homedepot homegoods homes homesense honda horse hospital host hosting hot hotels hotmail ' +
  'house how hr hsbc ht hu hughes hyatt hyundai ibm icbc ice icu id ie ieee ifm ikano il im imamat imdb immo ' +
  'immobilien in inc industries infiniti info ing ink institute insurance insure int international intuit ' +
  'investments io ipiranga iq ir irish is ismaili ist istanbul it itau itv jaguar java jcb je jeep jetzt jewelry jio ' +
  'jll jm jmp jnj jo jobs joburg jot joy jp jpmorgan jprs juegos kaufen kddi ke kerryhotels kerryproperties kfh kg ' +
  'kh ki kia kids kim kindle kitchen kiwi km kn koeln komatsu kosher kp kpmg kpn kr krd kred kuokgroup kw ky kyoto ' +
  'kz la lacaixa lamborghini lamer land landrover lanxess lasalle lat latino latrobe law lawyer lb lc lds lease ' +
  'leclerc lefrak legal lego lexus lgbt li lidl life lifeinsurance lifestyle lighting like lilly limited limo ' +
  'lincoln link live living lk llc llp loan loans locker locus lol london lotte lotto love lpl lplfinancial lr ls ' +
  'lt ltd ltda lu lundbeck luxe luxury lv ly ma madrid maif maison makeup man management mango map market marketing ' +
  'markets marriott marshalls mattel mba mc mckinsey md me med media meet melbourne meme memorial men menu merck ' +
  'merckmsd mg mh miami microsoft mil mini mint mit mitsubishi mk ml mlb mls mm mma mn mo mobi mobile moda moe moi ' +
  'mom monash money monster mormon mortgage moscow moto motorcycles mov movie mp mq mr ms msd mt mtn mtr mu museum ' +
  'music mv mw mx my mz na nab nagoya name navy nba nc ne nec net netbank netflix network neustar new news next ' +
  'nextdirect nexus nf nfl ng ngo nhk ni nico nike nikon ninja nissan nissay nl no nokia norton now nowruz nowtv np ' +
  'nr nra nrw ntt nu nyc nz obi observer office okinawa olayan olayangroup ollo om omega one ong onl online ooo open ' +
  'oracle orange org organic origins osaka otsuka ott ovh pa page panasonic paris pars partners parts party pay pccw ' +
  'pe pet pf pfizer pg ph pharmacy phd philips phone photo photography photos physio pics pictet pictures pid pin ' +
  'ping pink pioneer pizza pk pl place play playstation plumbing plus pm pn pnc pohl poker politie porn post pr ' +
  'praxi press prime pro prod productions prof progressive promo properties property protection pru prudential ps ' +
  'pt pub pw pwc py qa qpon quebec quest racing radio re read realestate realtor realty recipes red redumbrella ' +
  'rehab reise reisen reit reliance ren rent rentals repair report republican rest restaurant review reviews ' +
  'rexroth rich richardli ricoh ril rio rip ro rocks rodeo rogers room rs rsvp ru rugby ruhr run rw rwe ryukyu sa ' +
  'saarland safe safety sakura sale salon samsclub samsung sandvik sandvikcoromant sanofi sap sarl sas save saxo sb ' +
  'sbi sbs sc scb schaeffler schmidt scholarships school schule schwarz science scot sd se search seat secure ' +
  'security seek select sener services seven sew sex sexy sfr sg sh shangrila sharp shell shia shiksha shoes shop ' +
  'shopping shouji show si silk sina singles site sj sk ski skin sky skype sl sling sm smart smile sn sncf so soccer ' +
  'social softbank software sohu solar solutions song sony soy spa space sport spot sr srl ss st stada staples star ' +
  'statebank statefarm stc stcgroup stockholm storage store stream studio study style su sucks supplies supply ' +
  'support surf surgery suzuki sv swatch swiss sx sy sydney systems sz tab taipei talk taobao target tatamotors ' +
  'tatar tattoo tax taxi tc tci td tdk team tech technology tel temasek tennis teva tf tg th thd theater theatre ' +
  'tiaa tickets tienda tips tires tirol tj tjmaxx tjx tk tkmaxx tl tm tmall tn to today tokyo tools top toray ' +
  'toshiba total tours town toyota toys tr trade trading training travel travelers travelersinsurance trust trv tt ' +
  'tube tui tunes tushu tv tvs tw tz ua ubank ubs ug uk unicom university uno uol ups us uy uz va vacations vana ' +
  'vanguard vc ve vegas ventures verisign versicherung vet vg vi viajes video vig viking villas vin vip virgin visa ' +
  'vision viva vivo vlaanderen vn vodka volvo vote voting voto voyage vu wales walmart walter wang wanggou watch ' +
  'watches weather weatherchannel web webcam weber website wed wedding weibo weir wf whoswho wien wiki williamhill ' +
  'win windows wine winners wme woodside work works world wow ws wtc wtf xbox xerox xin xxx xyz yachts yahoo ' +
  'yamaxun yandex ye yodobashi yoga yokohama you youtube yt yun za zappos zara zero zip zm zone zuerich zw'
).split(' '));
// File names that end in a real TLD ("notes.md", "setup.exe" is no TLD, but "main.py" and "list.zip" are): never a site.
const FILE_EXT = new Set(['app', 'exe', 'txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'json',
  'js', 'py', 'sh', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'mp3', 'mp4', 'mov', 'rs', 'pl', 'ps']);
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Sites by their spoken name, when no installed app has that name.
const SITES = {
  youtube: 'www.youtube.com', γιουτιουμπ: 'www.youtube.com', google: 'www.google.com', γκουγκλ: 'www.google.com',
  gmail: 'mail.google.com', 'google maps': 'www.google.com/maps', 'google drive': 'drive.google.com',
  'google calendar': 'calendar.google.com', 'google translate': 'translate.google.com', github: 'github.com',
  facebook: 'www.facebook.com', φεισμπουκ: 'www.facebook.com', instagram: 'www.instagram.com', ινσταγκραμ: 'www.instagram.com',
  twitter: 'x.com', reddit: 'www.reddit.com', wikipedia: 'www.wikipedia.org', βικιπαιδεια: 'el.wikipedia.org',
  netflix: 'www.netflix.com', amazon: 'www.amazon.com', linkedin: 'www.linkedin.com', chatgpt: 'chatgpt.com',
  claude: 'claude.ai', whatsapp: 'web.whatsapp.com', spotify: 'open.spotify.com', outlook: 'outlook.live.com',
  twitch: 'www.twitch.tv', tiktok: 'www.tiktok.com', pinterest: 'www.pinterest.com', ebay: 'www.ebay.com',
  'stack overflow': 'stackoverflow.com', skroutz: 'www.skroutz.gr', σκρουτζ: 'www.skroutz.gr', bbc: 'www.bbc.com',
};

// "youtube dot com" or "github.com" (folded) -> "https://github.com/", or null. Host only: a path is a task for the agent.
export function siteUrl(name) {
  const host = name.replace(/ (?:dot|τελεια) /g, '.').replace(/\.$/, '');
  if (host.length > 253 || !HOST.test(host)) return null;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (!TLDS.has(tld) || FILE_EXT.has(tld)) return null;
  return `https://${host}/`;
}

// ---- Grammar ----

// Whole phrases (folded) of the named shortcuts.
const PHRASES = Object.entries({
  copy: 'copy(?: (?:that|this|it))?|αντιγραφη|αντεγραψε(?: (?:το|αυτο|τα))?|κανε αντιγραφη',
  paste: 'paste(?: (?:it|that|this|here))?|επικολληση|επικολλησε(?: (?:το|αυτο|εδω))?|κανε επικολληση',
  cut: 'cut(?: (?:that|this|it))?|αποκοπη|κοψε(?: (?:το|αυτο))?|κανε αποκοπη',
  undo: 'undo(?: (?:that|this|it))?|αναιρεση|αναιρεσε(?: (?:το|αυτο))?|κανε αναιρεση',
  redo: 'redo(?: (?:that|this|it))?|ακυρωση αναιρεσης|επαναληψη ενεργειας|κανε redo',
  selectAll: 'select (?:all|everything)|επιλογη (?:ολων|ολου)|(?:επιλεξε|διαλεξε) (?:ολα|τα παντα)',
  newTab: '(?:open )?(?:a )?new tab|(?:ανοιξε )?(?:μια )?(?:νεα|καινουργια|καινουρια) καρτελα',
  closeTab: 'close (?:the |this )?tab|κλεισε (?:την |τη |αυτη την |αυτη τη )?καρτελα',
  nextTab: '(?:(?:go|switch) to )?(?:the )?next tab|(?:πηγαινε (?:στην )?)?επομενη καρτελα',
  prevTab: '(?:(?:go|switch) to )?(?:the )?(?:previous|prev) tab|(?:πηγαινε (?:στην )?)?προηγουμενη καρτελα',
  back: '(?:go )?back|go back a page|previous page|(?:πηγαινε |γυρνα |γυρισε )?πισω|προηγουμενη σελιδα',
  forward: 'go forward|next page|(?:πηγαινε )?μπροστα|επομενη σελιδα',
  reload: '(?:reload|refresh)(?: (?:the|this) page)?|ανανεωση(?: (?:της )?σελιδας)?|(?:ανανεωσε|ξαναφορτωσε)(?: (?:τη|την|αυτη τη) σελιδα)?',
  zoomIn: 'zoom in|(?:κανε )?μεγεθυνση|(?:κανε )?ζουμ(?: μεσα)?',
  zoomOut: 'zoom out|(?:κανε )?σμικρυνση|ζουμ εξω|ξεζουμαρε',
  zoomReset: 'reset (?:the )?zoom|zoom reset|actual size|normal size|επαναφορα (?:του )?ζουμ|κανονικο (?:ζουμ|μεγεθος)',
  top: '(?:(?:scroll|go|jump) (?:up )?to (?:the )?)?top(?: of the page)?|scroll all the way up|(?:πηγαινε |παμε )?(?:στην αρχη|στην κορυφη)(?: της σελιδας)?',
  bottom: '(?:(?:scroll|go|jump) (?:down )?to (?:the )?)?bottom(?: of the page)?|scroll all the way down|(?:πηγαινε |παμε )?στο τελος(?: της σελιδας)?',
  pageDown: 'page down',
  pageUp: 'page up',
}).map(([name, re]) => [name, new RegExp(`^(?:${re})$`, 'u')]);

const AMOUNT = { 'a little': 'little', 'a little bit': 'little', 'a bit': 'little', slightly: 'little', λιγο: 'little', λιγακι: 'little',
  'a lot': 'lot', lots: 'lot', πολυ: 'lot', more: 'normal' };
const SCROLL_EN = /^(?:scroll|go|move) (up|down)(?: (a little(?: bit)?|a bit|slightly|a lot|lots|more))?$/u;
const SCROLL_EL = /^(?:(λιγο|λιγακι|πολυ) )?(?:(?:κανε )?(?:σκρολ|scroll) |κυλισε |κυλα |πηγαινε |παμε )?(?:(λιγο|λιγακι|πολυ) )?(?:πιο )?(κατω|πανω)(?: (λιγο|λιγακι|πολυ))?$/u;
const SCROLL_EL_VERB = /^(κατεβα|ανεβα)(?: (λιγο|λιγακι|πολυ))?$/u;
const REPEAT = /^(?:again|once more|one more time|keep going|more|scroll more|do it again|ξανα|παλι|ακομα|ακομη|αλλη μια(?: φορα)?|(?:κι|και) αλλο|ξανα το ιδιο|το ιδιο ξανα)$/u;
const REPEAT_LITTLE = /^(?:(?:a )?(?:little|tiny|bit|little bit) more|λιγο (?:ακομα|ακομη)|λιγακι (?:ακομα|ακομη)|(?:κι|και) αλλο λιγο)$/u;
const PRESS = /^(?:press|hit|push|πατα|πατησε)(?: (?:the|το|τα))? (.+)$/u;
// Type keeps the letters of the original text, so its verb matches the text before folding.
const TYPE = /^(?:type|γρ[άα]ψε|πληκτρολ[όο]γησε)\s+(.+)$/iu;
const OPEN = /^(?:open|launch|start|ανοιξε|ξεκινα|ξεκινησε|τρεξε) (.+)$/u;
const GO = /^(?:go to|visit|navigate to|(?:πηγαινε|μπες|παμε) (?:στο|στη|στην|σε)) (.+)$/u;
const QUOTED = /^(?:"(.+)"|“(.+)”|«(.+)»|'(.+)')$/su;

const scroll = (direction, amount = 'normal') => ({ tool: 'scroll', input: { desktop: 'user', direction, amount: NOTCHES[amount] }, label: `Scroll ${direction}` });
const key = (combo, label) => ({ tool: 'key', input: { desktop: 'user', combo }, label });

// The words after "open" or "go to" (folded) without articles and an "app" word, or null when they read like a task.
function target(words) {
  const name = words.replace(/^(?:the|my|το|τη|την|τον|τα|ο|η) /u, '').replace(/^(?:app|application|εφαρμογη) /u, '')
    .replace(/ (?:app|application)$/u, '').trim();
  if (!name || name.length > 60 || name.split(' ').length > 4 || TASK.test(name) || ARTICLE.test(name)) return null;
  return /^[\p{L}\p{N} .'&+-]+$/u.test(name) ? name : null;
}

// The language packs (src/lang) of a part: "mix" is Greek and English; an unknown code has none.
const packCodes = (lang) => (lang === 'mix' ? ['el', 'en'] : pack(lang) ? [lang] : []);

// One utterance -> what it asks for, or null (send it to the agent). system: "linux", "win32" or "darwin". lang: the
// language of the part ("mix" or a code of src/lang); the language pack answers what the Greek and English grammar
// does not know.
// The result is a step { tool, input, label } (tool names of src/tools.js, on the user's screen), { repeat: 1 or 0.5 }
// (the last instant command again, or half of its scroll), or { app, site } (an installed app by that name, else the
// site, else the agent).
export function match(text, { os: system = process.platform, lang = 'mix' } = {}) {
  if (typeof text !== 'string' || text.length > MAX_TEXT || /[\r\n\0]/.test(text)) return null;
  const m = grammar(text, system);
  if (m !== undefined) return m;
  for (const code of packCodes(lang)) {
    const p = packInstant(text, code);
    if (p) return fromPack(p, system);
  }
  return null;
}

// The result of a language pack (src/lang instant()) -> a step of match(), or null. The pack has found the words; the
// same key, type and site checks as the grammar run here.
function fromPack(p, system) {
  if (p.shortcut) {
    const { label, combo } = shortcut(p.shortcut, system);
    return pressable(combo, system) ? key(combo, `${label} (${combo})`) : null;
  }
  if (p.scroll) return scroll(p.scroll, p.amount);
  if (p.repeat) return { repeat: p.repeat };
  if (p.press) {
    const combo = spokenCombo(p.press, system);
    return combo ? key(combo, `Press ${combo}`) : null;
  }
  if (p.type) return typeStep(p.type);
  const name = fold(p.open ?? p.go ?? '');
  if (!name || name.length > 60 || !/^[\p{L}\p{N} .'&+-]+$/u.test(name)) return null;
  if (p.go || siteUrl(name)) return site(name);
  return { app: name, site: site(name) };
}

const typeStep = (out) => (!out.trim() || /[\p{Cc}]/u.test(out) ? null
  : { tool: 'type_text', input: { desktop: 'user', text: out }, label: `Type ${out.length} characters` });
const site = (name) => {
  const url = siteUrl(name) ?? (Object.hasOwn(SITES, name) ? new URL(`https://${SITES[name]}`).href : null);
  return url && { tool: 'web_open', input: { desktop: 'user', url, newTab: true }, label: `Open ${new URL(url).hostname}` };
};

// The Greek and English grammar: a step, null (a command it knows that cannot run, or a task for the agent), or
// undefined (no command of the grammar: the language pack may know it).
function grammar(text, system) {
  let raw = text.normalize('NFC').trim().replace(POLITE_HEAD, '').replace(POLITE_TAIL, '');
  // A question is for the agent; the Greek question mark is ";" (or U+037E).
  if (/[?;\u037e]\s*$/u.test(raw)) return null;
  raw = raw.replace(/[\s.!…·]+$/u, '');
  const s = fold(raw).replace(/[.!…·,]+(?= |$)/gu, '');
  if (!s) return null;

  for (const [name, re] of PHRASES) {
    if (!re.test(s)) continue;
    const { label, combo } = shortcut(name, system);
    return pressable(combo, system) ? key(combo, `${label} (${combo})`) : null;
  }
  let m;
  if ((m = SCROLL_EN.exec(s))) return scroll(m[1], AMOUNT[m[2]] ?? 'normal');
  if ((m = SCROLL_EL.exec(s))) return scroll(m[3] === 'κατω' ? 'down' : 'up', AMOUNT[m[1] ?? m[2] ?? m[4]] ?? 'normal');
  if ((m = SCROLL_EL_VERB.exec(s))) return scroll(m[1] === 'κατεβα' ? 'down' : 'up', AMOUNT[m[2]] ?? 'normal');
  if (REPEAT.test(s)) return { repeat: 1 };
  if (REPEAT_LITTLE.test(s)) return { repeat: 0.5 };
  if ((m = PRESS.exec(s))) {
    const combo = spokenCombo(m[1], system);
    return combo ? key(combo, `Press ${combo}`) : null;
  }
  if ((m = TYPE.exec(raw))) {
    const body = m[1].trim(), q = QUOTED.exec(body);
    const out = q ? q.slice(1).find((x) => x !== undefined) : body;
    // Unquoted text that reads like a task goes to the agent ("type a reply to Anna"); quotes make it literal.
    if (!q && (ARTICLE.test(fold(body)) || TASK.test(fold(body)))) return null;
    return typeStep(out);
  }
  if ((m = GO.exec(s))) {
    const name = target(m[1]);
    return name ? site(name) : null;
  }
  if ((m = OPEN.exec(s))) {
    const name = target(m[1]);
    if (!name) return null;
    if (siteUrl(name)) return site(name);
    return { app: name, site: site(name) };
  }
  return undefined;
}

// ---- Installed apps ----

// The folders that hold the apps of an OS: Linux .desktop files (XDG), Windows Start menu shortcuts, macOS .app bundles.
export function appDirs({ os: system = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (system === 'win32') {
    const menu = 'Microsoft\\Windows\\Start Menu\\Programs';
    return [env.APPDATA, env.PROGRAMDATA ?? env.ProgramData].filter(Boolean).map((d) => path.win32.join(d, menu));
  }
  if (system === 'darwin') return ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', path.join(home, 'Applications')];
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local/share');
  const dataDirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter((d) => path.isAbsolute(d));
  return [dataHome, ...dataDirs].map((d) => path.join(d, 'applications'));
}

// The [Desktop Entry] keys of a .desktop file.
function desktopEntry(text) {
  const out = {};
  let inside = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('[')) { inside = line.trim() === '[Desktop Entry]'; continue; }
    const m = inside && /^([A-Za-z0-9-]+(?:\[[A-Za-z_@.]+\])?)\s*=\s*(.*)$/.exec(line);
    if (m && !Object.hasOwn(out, m[1])) out[m[1]] = m[2].trim();
  }
  return out;
}

// The command that starts an app. The text comes from the app folders, never from the spoken words. A name with a
// character the shell would read is skipped (the desk starts apps through a shell: Hyprland exec, cmd.exe start, sh).
function appCommand(system, file, entry) {
  if (system === 'win32') return /^[^"%\r\n]+$/.test(file) ? `start "" "${file}"` : null;
  if (system === 'darwin') return /^[^"$`\\\r\n]+$/.test(file) ? `open -a "${file}"` : null;
  // Desktop Entry spec: field codes (%f, %U, ...) are for files and URLs; "%%" is a percent sign.
  const exec = entry.Exec?.replace(/\s+%[fFuUdDnNickvm]/g, '').replace(/%%/g, '%').trim();
  return exec && !/[\r\n]/.test(exec) ? exec : null;
}

// The installed apps: [{ name, names (folded), command }]. Missing folders count as empty.
export async function installedApps({ os: system = process.platform, dirs = appDirs({ os: system }) } = {}) {
  const out = [], seen = new Set();
  for (const dir of dirs) {
    let files;
    try { files = await fs.promises.readdir(dir, { recursive: system !== 'darwin' }); } catch { continue; }
    for (const rel of files) {
      if (out.length >= APPS_MAX) return out;
      const file = path.join(dir, rel);
      if (system === 'darwin' || system === 'win32') {
        const ext = system === 'darwin' ? '.app' : '.lnk', base = path.basename(rel, ext);
        if (!rel.endsWith(ext) || seen.has(base.toLowerCase()) || /uninstall|readme|help|website/i.test(base)) continue;
        const command = appCommand(system, file);
        if (!command) continue;
        seen.add(base.toLowerCase());
        out.push({ name: base, names: [fold(base)], generic: [], command });
        continue;
      }
      // A desktop id: the path below applications/ with / as - (XDG). The first folder wins (user files first).
      if (!rel.endsWith('.desktop')) continue;
      const id = rel.slice(0, -8).replaceAll('/', '-');
      if (seen.has(id)) continue;
      seen.add(id);
      let text;
      try {
        if ((await fs.promises.stat(file)).size > 65536) continue;
        text = await fs.promises.readFile(file, 'utf8');
      } catch { continue; }
      const e = desktopEntry(text);
      if (e.Type !== 'Application' || e.NoDisplay === 'true' || e.Hidden === 'true' || e.Terminal === 'true' || !e.Name) continue;
      const command = appCommand(system, file, e);
      if (!command) continue;
      const names = [e.Name, e['Name[el]'], id.split('.').pop()].filter(Boolean).map(fold);
      const generic = [e.GenericName, e['GenericName[el]']].filter(Boolean).map(fold);
      out.push({ name: e.Name, names, generic, command });
    }
  }
  return out;
}

// The app a spoken name means: its name or desktop id, then the end or the start of a longer name ("chrome" is
// "Google Chrome", "brave" is "Brave Web Browser"), then a generic name ("web browser"). exact: the first rank only.
// The shortest name wins a tie.
export function findApp(apps, name, { exact = false } = {}) {
  const part = (n) => name.length >= 4 && (n.endsWith(' ' + name) || n.startsWith(name + ' '));
  const ranks = [(a) => a.names.includes(name), (a) => a.names.some(part), (a) => a.generic.includes(name)];
  for (const rank of exact ? ranks.slice(0, 1) : ranks) {
    const hits = apps.filter(rank);
    if (hits.length) return hits.reduce((a, b) => (b.name.length < a.name.length ? b : a));
  }
  return null;
}

// ---- Running ----

// The safety rules of the agent tools (src/safety.js), through this one call: the reason a step is denied, or null.
const denied = (step) => checkTool('mcp__pc__' + step.tool, step.input) || null;

// desk: the platform desk (src/platform/index.js). onAction({ tool, desktop, label }): the feed shows it like an agent
// action. onError(message): a step that failed. apps: () => the installed apps (tests). web: the browser tools of the
// user's screen ({ open(desktop, url, opts) }; default: the shared Web of this desk, src/tools.js). now: the clock (tests).
// lang: () => the language setting ("mix" or a code of src/lang), for a part whose language the speech engine does not say.
export function createInstant({ desk, os: system = desk?.os ?? process.platform, onAction = () => {}, onError = () => {},
  apps = () => installedApps({ os: system }), web, now = Date.now, lang = () => 'mix' } = {}) {
  let last = null, queue = Promise.resolve(), browser = web ? Promise.resolve(web) : null;
  const able = typeof desk?.key === 'function';
  // The app list is read once in the background; a miss reads it again in the background when it is old, and that
  // request goes to the agent. Only an "open" before the first read waits for it.
  let list = null, listAt = 0, loading = null;
  const load = () => (loading ??= Promise.resolve().then(apps).catch(() => []).then((l) => {
    list = Array.isArray(l) ? l : [];
    listAt = now();
    loading = null;
    return list;
  }));
  const preload = able ? setTimeout(load, 1000).unref() : null;
  const getWeb = () => (browser ??= import('./tools.js').then(({ sharedWeb }) => sharedWeb(desk)));
  // An app by its own name, else a known site ("open google" is the site, not Google Chrome), else an app by a part
  // of its name.
  function app(m) {
    let hit = findApp(list, m.app, { exact: true });
    if (!hit && m.site) return m.site;
    hit ??= findApp(list, m.app);
    if (!hit && now() - listAt > APPS_STALE_MS) load();
    return hit ? { tool: 'launch', input: { desktop: 'user', command: hit.command }, label: `Open ${hit.name}` } : null;
  }
  async function run(step) {
    const { input } = step;
    if (step.tool === 'key') return desk.key('user', input.combo);
    if (step.tool === 'scroll') return desk.scroll('user', input.direction, input.amount);
    if (step.tool === 'type_text') return desk.type('user', input.text);
    if (step.tool === 'launch') return desk.launch('user', input.command);
    if (step.tool === 'web_open') return (await getWeb()).open('user', input.url, { newTab: input.newTab });
    throw new Error(`No instant tool ${step.tool}.`);
  }
  // A step that is half of a scroll (at least one notch); other steps run whole.
  const half = (step) => step.tool !== 'scroll' ? step : { ...step, input: { ...step.input, amount: Math.max(1, Math.round(step.input.amount / 2)) } };

  // Runs the text when it is an instant command: true when it ran, false when it goes to the agent. The answer is
  // synchronous (a promise only while the first app list loads), so a message after it keeps its order. The action
  // shows before the desk acts; the desk steps run one after the other. spoken: the language of the part when the speech
  // engine reports one, else the setting.
  function handle(text, spoken) {
    // Without the platform part (no desk input) every command goes to the agent, which says why.
    if (!able) return false;
    const code = spoken === 'mix' || pack(spoken) ? spoken : lang();
    const m = match(text, { os: system, lang: code });
    if (m?.app && !list) return load().then(() => handle(text, code));
    let step = null;
    if (m?.repeat) step = last && now() - last.at <= REPEAT_MS ? (m.repeat === 1 ? last.step : half(last.step)) : null;
    else if (m?.app) step = app(m);
    else step = m;
    // A step the safety rules deny goes to the agent: it knows the rules and finds a safe way or says why not
    // (e.g. "open chrome" is the web tools' browser there).
    if (!step || denied(step)) { last = null; return false; }
    if (!m.repeat) last = { step, at: now() };
    else last.at = now();
    onAction({ tool: step.tool, desktop: 'user', label: `${step.label} on your screen` });
    queue = queue.then(() => run(step)).catch((e) => onError(`${step.label} did not work: ${String(e?.message || e).slice(0, 200)}`));
    return true;
  }

  return {
    handle,
    // The steps that run now, done (tests and close).
    idle: () => queue,
    // The shared Web stays: its browsers outlive the daemon, like those of the agent tools.
    async close() { clearTimeout(preload); },
  };
}
