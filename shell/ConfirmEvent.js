.pragma library
// The confirm event (SPEC.md "Confirmations") for the shell pill, and its question in the UI language. The strings are
// the app's own language files (app/ui/i18n/<code>.json); the rules match app/ui/i18n.js and app/ui/confirm.js.
// Every field is checked: an event that does not fit is dropped, and a key or a param that does not fit shows the
// English text of the event. test/confirmi18n.test.js loads this file in node.

const LANGUAGES = ["en", "el", "es", "fr", "de", "it", "pt", "nl", "pl", "ru", "uk", "tr", "ar", "hi", "zh", "ja", "ko"]
const RISKS = ["send", "delete", "pay", "secret", "publish", "install", "command", "close"]
const KEY = /^[A-Za-z]{1,30}$/
const PARAMS = ["host", "app", "button", "field", "combo", "key", "role", "x", "y", "ref", "id", "file", "detail", "where", "place"]

function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v) }

// The uiLanguage setting ("auto" or a code) and the OS locales ("pt-BR", "zh_TW") -> a code of LANGUAGES, else "en".
function pick(setting, locales) {
  if (typeof setting === "string" && setting !== "auto" && LANGUAGES.indexOf(setting) >= 0) return setting
  const list = Array.isArray(locales) ? locales : [locales]
  for (let i = 0; i < list.length; i++) {
    const code = typeof list[i] === "string" ? list[i].trim().toLowerCase().split(/[-_.@]/)[0] : ""
    if (LANGUAGES.indexOf(code) >= 0) return code
  }
  return "en"
}

// The text of a language file -> its strings (only string values of at most 1000 characters); bad text -> {}.
function strings(text) {
  const out = {}
  if (typeof text !== "string" || text.length > 256 * 1024) return out
  let raw
  try { raw = JSON.parse(text) } catch (e) { return out }
  if (!isObj(raw)) return out
  for (const k in raw) if (Object.prototype.hasOwnProperty.call(raw, k) && typeof raw[k] === "string" && raw[k].trim() && raw[k].length <= 1000) out[k] = raw[k]
  return out
}

// A line of the control socket -> { id, text, risk, key, params } for a confirm event, or null.
function parse(ev) {
  if (!isObj(ev) || ev.ev !== "confirm" || typeof ev.id !== "string" || !/^[0-9a-f]{32}$/.test(ev.id)) return null
  if (typeof ev.text !== "string" || ev.text.length > 400 || RISKS.indexOf(ev.risk) < 0) return null
  let params = isObj(ev.params) ? {} : null
  for (const k in (params ? ev.params : {})) {
    const v = ev.params[k]
    if (PARAMS.indexOf(k) < 0 || typeof v !== "string" || v.length > 200) { params = null; break }
    params[k] = v
  }
  return { id: ev.id, text: ev.text, risk: ev.risk, key: typeof ev.key === "string" && KEY.test(ev.key) ? ev.key : null, params: params }
}

// t(key, vars): the text in the language, else in English, else null. Slots take the values as they are (one pass).
function translate(own, english, key, vars) {
  const has = (o) => Object.prototype.hasOwnProperty.call(o, key)
  const text = has(own) ? own[key] : has(english) ? english[key] : null
  if (text === null || !vars) return text
  return text.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null ? String(vars[k]) : m))
}

// The question of a parsed event in the language: lang "en", an unknown key or no params -> null (the English text).
// short: the pill line only; else with the risk sentence and the detail (a command, a script, a text).
function question(q, lang, own, english, short) {
  if (!q || lang === "en" || !q.key || !q.params) return null
  const p = q.params
  const t = (k, vars) => translate(own, english, k, vars)
  const vars = {}
  for (const k in p) vars[k] = p[k]
  vars.host = p.host !== undefined ? p.host : t(p.place === "window" ? "confirm.theWindow" : "confirm.thePage")
  vars.app = p.app !== undefined ? p.app : t("confirm.theWindow")
  vars.where = p.where === "user" ? (t("confirm.onScreen") || "") : ""
  const text = t("confirm.q." + q.key, vars)
  if (text === null) return null
  return short ? text : [text, t("confirm.why." + q.risk), p.detail].filter(Boolean).join(" ")
}

// A label of the pill (Deny, Allow, a risk name) in the language, else the English fallback given.
function label(own, english, key, fallback) {
  const v = translate(own, english, key, null)
  return v === null ? fallback : v
}
