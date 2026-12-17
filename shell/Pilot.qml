import QtQuick
import Quickshell
import Quickshell.Io
import "SettingsEvent.js" as SettingsEvent

// Connection to the Pilot daemon control socket. Holds the daemon state, the
// newest line for the pill and the feed. Every incoming field is validated;
// a malformed event is dropped.
Scope {
  id: root

  readonly property string runtime: {
    const r = Quickshell.env("PILOT_RUNTIME")
    return r && r.length > 0 ? r : Quickshell.env("XDG_RUNTIME_DIR") + "/pilot"
  }
  readonly property bool connected: sock.connected

  property bool listening: false
  property string mode: "agent"
  property string voice: "off"
  property string agent: "idle"
  property var session: null
  property string model: ""
  property bool peek: false
  property string own: "down"
  property string stt: "unknown"
  property real level: 0

  // Newest line for the pill. kind: partial, you, claude, action, error, typed.
  property string lineText: ""
  property string lineKind: ""

  // Newest peek frame of Claude's own desktop. cx and cy stay null when the
  // daemon does not know the cursor position.
  property string peekPath: ""
  property int peekW: 0
  property int peekH: 0
  property var peekCx: null
  property var peekCy: null

  readonly property ListModel feed: ListModel {}
  readonly property int feedMax: 200

  // Settings from the last `settings` event (checked in SettingsEvent.js); null
  // until the daemon sends one. A field that fails its check stays null. The
  // schema and the groups build the rows of the settings view; the voice
  // catalog and the commands the daemon offers build the Voices list.
  property var settings: null
  property var settingsOptions: ({})
  property var settingsSchema: []
  property var settingsGroups: []
  property var settingsVoices: []
  property var settingsCommands: []
  // The provider catalog of the settings event, whether a key is saved per
  // provider (never the key), and the model list of each provider from the
  // `models` command: { models: [{ value, label }], error, loading }.
  property var settingsProviders: []
  property var settingsKeys: ({})
  property var providerModels: ({})
  // Field key (dotted for keys.*) -> message of the last `error` with source
  // "settings". The error event names no key, so it goes to the last key sent.
  property var settingsErrors: ({})
  property string lastSetKey: ""

  // Spec defaults for the widget-only settings until the daemon sends values.
  readonly property bool popupsOn: settings && settings.popups != null ? settings.popups : true
  readonly property int popupSeconds: settings && settings.popupSeconds != null ? settings.popupSeconds : 5
  readonly property string pillMode: settings && settings.pill != null ? settings.pill : "always"
  readonly property real lineHeight: settings && settings.lineHeight != null ? settings.lineHeight : 1.6
  readonly property string answerLength: settings && settings.answerLength != null ? settings.answerLength : "short"
  readonly property string theme: settings && settings.theme != null ? settings.theme : "system"
  // The agent the user signed in to, by the label of its provider ("Claude", "ChatGPT"); "the agent" while unknown.
  readonly property string agentName: {
    const list = settingsOptions.provider || []
    for (const o of list) if (settings && o.value === settings.provider) return o.label
    return "the agent"
  }
  readonly property string agentTitle: agentName.charAt(0).toUpperCase() + agentName.slice(1)

  signal cursor(string desktop, real x, real y, string phase)
  signal action(string label)
  signal done(bool ok, string summary)
  signal failed(string source, string message)
  // Any event from the daemon (the pill in "active" mode shows on it).
  signal activity()
  // Download progress of one speech model: { id, received, total, status }.
  signal modelProgress(var p)

  function isStr(v, max) { return typeof v === "string" && v.length <= max }
  function isNum(v) { return typeof v === "number" && isFinite(v) }
  function isOneOf(v, list) { return typeof v === "string" && list.indexOf(v) >= 0 }
  function numOrNull(v) { return isNum(v) ? v : null }

  function sendObj(obj) {
    if (!sock.connected) return false
    sock.write(JSON.stringify(obj) + "\n")
    sock.flush()
    return true
  }

  // Returns true when the text was sent. Empty or too long text is refused.
  function sendText(text) {
    const t = typeof text === "string" ? text.trim() : ""
    if (t.length < 1 || t.length > 8000) return false
    return sendObj({ cmd: "send", text: t })
  }
  function toggleListen() { return sendObj({ cmd: "listen", on: "toggle" }) }
  function toggleMode() { return sendObj({ cmd: "mode", mode: mode === "agent" ? "dictate" : "agent" }) }
  function stop() { return sendObj({ cmd: "stop" }) }
  function newSession() { return sendObj({ cmd: "new" }) }
  function setPeek(on) { return sendObj({ cmd: "peek", on: on }) }

  function setSetting(key, value) {
    const errs = Object.assign({}, settingsErrors)
    delete errs[key]
    settingsErrors = errs
    lastSetKey = key
    return sendObj({ cmd: "set", key: key, value: value })
  }

  function setModels(provider, entry) {
    const m = Object.assign({}, providerModels)
    m[provider] = entry
    providerModels = m
  }
  // The model list of a provider (SPEC.md `models`); the reply comes as a `models` event with `provider`.
  function requestModels(provider) {
    if (!sendObj({ cmd: "models", provider: provider })) return false
    setModels(provider, { models: [], error: "", loading: true })
    return true
  }
  // An API key goes to the daemon in a `login` command only; the field that held it is empty by then.
  function saveKey(provider, key) {
    const errs = Object.assign({}, settingsErrors)
    delete errs.providerKey
    settingsErrors = errs
    if (!/^\S{8,400}$/.test(key)) {
      errs.providerKey = "This key is not valid. Paste the whole key."
      settingsErrors = errs
      return false
    }
    return sendObj({ cmd: "login", provider: provider, method: "apiKey", apiKey: key })
  }
  function removeKey(provider) { return sendObj({ cmd: "logout", provider: provider }) }

  function setLine(kind, text) {
    lineKind = kind
    lineText = text
  }

  function addLog(at, kind, text) {
    feed.append({ at: at, kind: kind, text: text })
    if (feed.count > feedMax) feed.remove(0, feed.count - feedMax)
  }

  function resetState() {
    listening = false
    voice = "off"
    agent = "idle"
    peek = false
    level = 0
    settings = null
    settingsOptions = {}
    settingsSchema = []
    settingsGroups = []
    settingsVoices = []
    settingsCommands = []
    settingsProviders = []
    settingsKeys = {}
    providerModels = {}
    settingsErrors = {}
    setLine("", "")
  }

  function handle(line) {
    let ev
    try { ev = JSON.parse(line) } catch (e) { return }
    if (!ev || typeof ev !== "object" || typeof ev.ev !== "string") return

    switch (ev.ev) {
    case "state":
      if (typeof ev.listening === "boolean") listening = ev.listening
      if (isOneOf(ev.mode, ["agent", "dictate"])) mode = ev.mode
      if (isOneOf(ev.voice, ["off", "ready", "speech", "transcribing"])) voice = ev.voice
      if (isOneOf(ev.agent, ["idle", "thinking", "acting"])) agent = ev.agent
      if (ev.session === null || isStr(ev.session, 200)) session = ev.session
      if (isStr(ev.model, 200)) model = ev.model
      if (typeof ev.peek === "boolean") peek = ev.peek
      if (isOneOf(ev.own, ["up", "down"])) own = ev.own
      if (isOneOf(ev.stt, ["ok", "down", "unknown"])) stt = ev.stt
      if (!listening) level = 0
      break
    case "level":
      if (isNum(ev.rms)) {
        level = Math.max(0, Math.min(1, ev.rms))
        levelDecay.restart()
      }
      break
    case "partial":
      if (isStr(ev.text, 8000)) setLine("partial", ev.text)
      break
    case "final":
      if (isStr(ev.text, 8000)) setLine("you", ev.text)
      break
    case "typed":
      if (isStr(ev.text, 8000)) setLine("typed", ev.text)
      break
    case "settings": {
      const t = SettingsEvent.parse(ev)
      if (!t) break
      // The same schema keeps its rows (and the focus in them); a new one rebuilds them.
      if (JSON.stringify(t.schema) !== JSON.stringify(settingsSchema)) settingsSchema = t.schema
      if (JSON.stringify(t.groups) !== JSON.stringify(settingsGroups)) settingsGroups = t.groups
      if (JSON.stringify(t.voices) !== JSON.stringify(settingsVoices)) settingsVoices = t.voices
      settingsCommands = t.commands
      if (JSON.stringify(t.providers) !== JSON.stringify(settingsProviders)) settingsProviders = t.providers
      settingsKeys = t.keys
      settingsOptions = t.options
      settings = t.values
      break
    }
    case "models": {
      // A reply of the `models` command names a provider; a download progress names a model id.
      const list = SettingsEvent.providerModels(ev)
      if (list) {
        setModels(list.provider, { models: list.models, error: list.error, loading: false })
        break
      }
      const p = SettingsEvent.progress(ev)
      if (p) modelProgress(p)
      break
    }
    case "login": {
      // A key saved or removed: the key row follows at once; the next settings event has the same answer.
      const id = isStr(ev.provider, 20) ? ev.provider : ""
      if (!Object.prototype.hasOwnProperty.call(settingsKeys, id) || typeof ev.signedIn !== "boolean") break
      const k = Object.assign({}, settingsKeys)
      k[id] = ev.signedIn && ev.method === "apiKey"
      settingsKeys = k
      if (providerModels[id]) requestModels(id)
      break
    }
    case "agent_text":
      if (isStr(ev.text, 20000)) setLine("claude", ev.text)
      break
    case "action":
      if (isStr(ev.label, 500)) {
        setLine("action", ev.label)
        action(ev.label)
      }
      break
    case "error":
      if (!isStr(ev.message, 1000)) break
      if (ev.source === "login" || ev.source === "models") {
        const errs = Object.assign({}, settingsErrors)
        errs[ev.source === "login" ? "providerKey" : "model"] = ev.message
        settingsErrors = errs
        break
      }
      if (ev.source === "settings") {
        if (lastSetKey.length > 0) {
          const errs = Object.assign({}, settingsErrors)
          errs[lastSetKey] = ev.message
          settingsErrors = errs
        }
        break
      }
      setLine("error", ev.message)
      failed(isStr(ev.source, 40) ? ev.source : "", ev.message)
      break
    case "done":
      if (typeof ev.ok !== "boolean") break
      if (ev.ok === true && isStr(ev.summary, 300) && ev.summary.length > 0 && lineKind !== "claude")
        setLine("claude", ev.summary)
      done(ev.ok, isStr(ev.summary, 300) ? ev.summary : "")
      break
    case "cursor":
      if (isOneOf(ev.desktop, ["own", "user"]) && isNum(ev.x) && isNum(ev.y)
          && isOneOf(ev.phase, ["move", "click", "drag", "type", "hide"]))
        cursor(ev.desktop, ev.x, ev.y, ev.phase)
      break
    case "peek":
      if (isStr(ev.path, 4096) && ev.path.charAt(0) === "/" && isNum(ev.w) && isNum(ev.h) && ev.w > 0 && ev.h > 0) {
        peekW = ev.w
        peekH = ev.h
        peekCx = numOrNull(ev.cx)
        peekCy = numOrNull(ev.cy)
        peekPath = ev.path
      }
      break
    case "log":
      if (isNum(ev.at) && isOneOf(ev.kind, ["you", "claude", "action", "error", "typed"]) && isStr(ev.text, 20000))
        addLog(ev.at, ev.kind, ev.text)
      break
    }
    activity()
  }

  FileView {
    id: uiKey
    path: root.runtime + "/ui.key"
    blockLoading: true
  }

  Socket {
    id: sock
    path: root.runtime + "/ctl.sock"
    parser: SplitParser {
      onRead: data => root.handle(data)
    }
    onConnectionStateChanged: {
      if (connected) {
        root.feed.clear()
        // The key of this daemon run lets the bar answer confirmations (SPEC.md "Confirmations").
        uiKey.reload()
        const key = uiKey.text().trim()
        if (/^[0-9a-f]{64}$/.test(key)) root.sendObj({ cmd: "ui", key: key })
        root.sendObj({ cmd: "subscribe" })
      } else {
        root.resetState()
      }
    }
  }

  // Reconnect every 2 s while the daemon is down. Stops once connected.
  Timer {
    interval: 2000
    repeat: true
    triggeredOnStart: true
    running: !sock.connected
    onTriggered: sock.connected = true
  }

  // The daemon sends no level while silent; let the bar fall back to rest.
  Timer {
    id: levelDecay
    interval: 400
    onTriggered: root.level = 0
  }
}
