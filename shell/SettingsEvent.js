.pragma library
// Checks of the `settings` event (SPEC.md, src/settings.js event()) for the shell. The rows of the settings view come
// from `schema` and `groups`, so a new setting shows with no QML change; every field is checked here, and a field that
// fails its check is dropped (a value becomes null). test/shell-settings.test.js loads this file in node.

const TYPES = ["string", "number", "boolean"]
const KEY = /^[A-Za-z][\w.]{0,59}$/
const VOICE_ID = /^[\w.:+-]{1,80}$/
const COMMAND = /^[A-Za-z]{1,40}$/
const PROGRESS = ["downloading", "verifying", "installing", "ready", "done", "error"]
const PROVIDER_ID = /^[a-z][a-z0-9]{1,19}$/
const MODEL_ID = /^[A-Za-z0-9._:\/@+-]{1,200}$/
const KINDS = ["claude", "codex", "compat"]
const KEY_NEEDS = ["required", "optional", "none"]
// The groups of the provider picker, in order (src/providers/catalog.js entries).
const PROVIDER_GROUPS = ["Subscription", "Cloud API", "On this computer", "Other"]

function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v) }
function isStr(v, max) { return typeof v === "string" && v.length <= max }
function isNum(v) { return typeof v === "number" && isFinite(v) }
function text(v, max) { return isStr(v, max) ? v : "" }
function read(values, key) {
  if (key.indexOf("keys.") === 0) return isObj(values.keys) ? values.keys[key.slice(5)] : undefined
  return values[key]
}

// One schema entry -> { key, type, group, label, help, secret }, or null.
function spec(s) {
  if (!isObj(s) || !isStr(s.key, 60) || !KEY.test(s.key) || TYPES.indexOf(s.type) < 0) return null
  return { key: s.key, type: s.type, group: isStr(s.group, 40) && s.group.length > 0 ? s.group : "Other",
    label: isStr(s.label, 80) && s.label.length > 0 ? s.label : s.key, help: text(s.help, 300), secret: s.secret === true }
}

// A list of { value, label } (at most 100) or a range { min, max, step } (at most 1000 steps), or null.
function option(o) {
  if (Array.isArray(o)) {
    const out = []
    for (const x of o.slice(0, 100)) {
      if (!isObj(x) || !isStr(x.label, 80)) continue
      if (isStr(x.value, 100) || typeof x.value === "boolean" || isNum(x.value)) out.push({ value: x.value, label: x.label })
    }
    return out
  }
  if (isObj(o) && isNum(o.min) && isNum(o.max) && isNum(o.step) && o.step > 0 && o.max >= o.min && (o.max - o.min) / o.step <= 1000)
    return { min: o.min, max: o.max, step: o.step }
  return null
}

// A value of the type of its entry. A secret arrives as true or false (set or not), never as its text.
function value(s, v, opt) {
  if (s.secret) return typeof v === "boolean" ? v : null
  if (s.type === "boolean") return typeof v === "boolean" ? v : null
  if (s.type === "number") return isNum(v) && (!opt || opt.min === undefined || (v >= opt.min - 1e-9 && v <= opt.max + 1e-9)) ? v : null
  return isStr(v, 400) ? v : null
}

// The voice catalog: [{ id, lang, name, meta, sizeMb, installed, cloud }], at most 200. A cloud voice has no download.
function voices(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const v of list.slice(0, 200)) {
    if (!isObj(v) || !isStr(v.id, 80) || !VOICE_ID.test(v.id) || typeof v.installed !== "boolean") continue
    const lang = text(v.lang, 10), sizeMb = isNum(v.sizeMb) && v.sizeMb >= 0 ? Math.round(v.sizeMb) : null
    const meta = [{ el: "Greek", en: "English" }[lang] || lang, text(v.region, 40), text(v.sex, 10), text(v.quality, 20),
      sizeMb !== null ? sizeMb + " MB" : ""].filter(x => x.length > 0).join(" · ")
    out.push({ id: v.id, lang: lang, name: text(v.name, 80) || v.id, meta: meta, sizeMb: sizeMb, installed: v.installed, cloud: v.cloud === true })
  }
  return out
}

// The provider catalog: [{ id, name, kind, baseUrl, key, local, keyUrl }], at most 50. An address must be http(s); a
// key page must be https, as only those open in the browser.
function providers(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const p of list.slice(0, 50)) {
    if (!isObj(p) || !isStr(p.id, 20) || !PROVIDER_ID.test(p.id) || !isStr(p.name, 80) || p.name.length === 0
      || KINDS.indexOf(p.kind) < 0 || KEY_NEEDS.indexOf(p.key) < 0) continue
    out.push({ id: p.id, name: p.name, kind: p.kind, key: p.key, local: p.local === true,
      baseUrl: isStr(p.baseUrl, 300) && /^https?:\/\/[^\s]+$/.test(p.baseUrl) ? p.baseUrl : "",
      keyUrl: isStr(p.keyUrl, 300) && /^https:\/\/[^\s]+$/.test(p.keyUrl) ? p.keyUrl : "" })
  }
  return out
}
function providerGroup(p) { return p.kind !== "compat" ? 0 : p.id === "custom" ? 3 : p.local ? 2 : 1 }

// The picker choices: the catalog names in their groups, only the ids that the `provider` options allow.
function providerChoices(list, opts) {
  const allowed = Array.isArray(opts) ? opts.map(o => o.value) : null
  const out = []
  for (let g = 0; g < PROVIDER_GROUPS.length; g++)
    for (const p of list) if (providerGroup(p) === g && (!allowed || allowed.indexOf(p.id) >= 0))
      out.push({ value: p.id, label: p.name, group: PROVIDER_GROUPS[g] })
  return out
}

// The whole event -> { values, options, schema, groups, voices, commands, providers, keys }, or null when it has no
// values. With a catalog, a row "providerKey" follows the provider row, and a "baseUrl" row when the schema has none.
// `values` has the nested shape of the event ({ ..., keys: { talk, ... } }) with every schema key present.
function parse(ev) {
  if (!isObj(ev) || !isObj(ev.values)) return null
  const options = {}
  if (isObj(ev.options)) {
    for (const k of Object.keys(ev.options).slice(0, 200)) {
      const o = KEY.test(k) ? option(ev.options[k]) : null
      if (o) options[k] = o
    }
  }
  const schema = [], seen = {}
  for (const s of Array.isArray(ev.schema) ? ev.schema.slice(0, 200) : []) {
    const x = spec(s)
    if (!x || seen[x.key] || x.key === "providerKey") continue
    seen[x.key] = true
    schema.push(x)
  }
  const catalog = providers(ev.providers), keys = {}
  for (const p of catalog) keys[p.id] = isObj(ev.keys) && ev.keys[p.id] === true
  const at = schema.findIndex(s => s.key === "provider")
  if (catalog.length > 0 && at >= 0) {
    const g = schema[at].group
    schema.splice(at + 1, 0, { key: "providerKey", type: "string", group: g, label: "API key",
      help: "The key stays on this computer and goes only to the provider.", secret: false })
    if (!seen.baseUrl) schema.splice(at + 2, 0, { key: "baseUrl", type: "string", group: g, label: "Server address",
      help: "The address of the server, for example http://127.0.0.1:8080/v1.", secret: false })
  }
  const groups = []
  for (const g of Array.isArray(ev.groups) ? ev.groups.slice(0, 20) : [])
    if (isStr(g, 40) && g.length > 0 && groups.indexOf(g) < 0) groups.push(g)
  // A setting of a group that the list does not name still shows, in a group of its own at the end.
  for (const s of schema) if (groups.indexOf(s.group) < 0) groups.push(s.group)
  const values = { keys: {} }
  for (const s of schema) {
    const v = value(s, read(ev.values, s.key), options[s.key])
    if (s.key.indexOf("keys.") === 0) values.keys[s.key.slice(5)] = v
    else values[s.key] = v
  }
  const commands = []
  for (const c of Array.isArray(ev.commands) ? ev.commands.slice(0, 50) : [])
    if (isStr(c, 40) && COMMAND.test(c)) commands.push(c)
  return { values: values, options: options, schema: schema, groups: groups, voices: voices(ev.voices), commands: commands,
    providers: catalog, keys: keys }
}

// The reply of the `models` command -> { provider, models: [{ value, label }], error }, or null. At most 500 models;
// an id that is not a model id is dropped.
function providerModels(ev) {
  if (!isObj(ev) || !isStr(ev.provider, 20) || !PROVIDER_ID.test(ev.provider)) return null
  const models = []
  for (const m of Array.isArray(ev.models) ? ev.models.slice(0, 500) : []) {
    if (!isObj(m) || !isStr(m.id, 200) || !MODEL_ID.test(m.id)) continue
    models.push({ value: m.id, label: isStr(m.label, 200) && m.label.trim().length > 0 ? m.label : m.id })
  }
  return { provider: ev.provider, models: models, error: isStr(ev.error, 500) && ev.error.length > 0 ? ev.error : "" }
}

// A failure text of a provider in plain words (the same kinds as app/ui/lib.js providerError), else the text itself.
function providerSays(name, text) {
  if (!isStr(text, 500) || text.length === 0) return "The models did not load. Try again."
  if (/cannot use tools|does not support tools|tool(s| calling)? (is |are )?not supported/i.test(text))
    return "This model cannot use tools. Choose another model."
  if (/no (api )?key|key is missing|missing (api )?key/i.test(text)) return "Save a key for " + name + " first."
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid.{0,20}(api )?key|wrong key|incorrect.{0,20}key/i.test(text))
    return name + " does not accept the key. Check the key or save a new one."
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|not running|does not answer|timed? ?out|unreachable/i.test(text))
    return name + " does not answer. Make sure that the server runs and the address is correct, then click Refresh."
  return text
}
function isModelId(v) { return typeof v === "string" && MODEL_ID.test(v) }

// A `models` event (download progress of one model) -> { id, received, total, status }, or null.
function progress(ev) {
  if (!isObj(ev) || ev.provider !== undefined || !isStr(ev.id, 80) || !VOICE_ID.test(ev.id) || PROGRESS.indexOf(ev.status) < 0) return null
  return { id: ev.id, received: isNum(ev.received) && ev.received >= 0 ? ev.received : 0,
    total: isNum(ev.total) && ev.total > 0 ? ev.total : 0, status: ev.status }
}

// The text a search matches: label, help, key and group, in lower case.
function haystack(s) { return (s.label + " " + s.help + " " + s.key + " " + s.group).toLowerCase() }

// The few rows the panel shows first; the button "Advanced settings" shows every other row. A search shows all rows.
var BASIC = ["provider", "providerKey", "baseUrl", "model", "mode", "voiceReply", "lang", "micDevice", "keys.talk", "keys.dictate", "theme"]
function basic(key) { return BASIC.indexOf(key) >= 0 }
