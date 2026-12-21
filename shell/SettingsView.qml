import QtQuick
import Quickshell.Io
import "SettingsEvent.js" as SettingsEvent
import "Strings.js" as Strings

// All settings: the content of the app window after the "..." capsule, with a Back arrow to the spotlight, a search
// capsule on top, the groups as small grey headers and each setting as one glass row (SettingRow.qml). The rows come from `schema` and `groups` of the
// `settings` event (src/settings.js), so a new setting shows here with no QML
// change: a list of choices is a dropdown, a number range a stepper, a
// boolean a switch, `keys.*` the shortcut recorder, other text a text field,
// and a secret a masked field that shows only whether a value is saved.
// Each change sends `set` at once; every control shows the value from the
// last `settings` event, and an `error` with source "settings" shows in red
// under the row that was last changed. The Voice group lists the voice
// catalog with the buttons of the commands that the daemon offers. With the
// provider catalog in the event, the provider row is a grouped picker, a key
// row follows (the key goes out in `login` and never comes back), the server
// address shows for local providers and Custom, and the model of an
// OpenAI-compatible provider is the server's list, Refresh and a name field.
FocusScope {
  id: root

  required property var pilot
  // The UI language code (Strings.js).
  property string lang: "en"
  signal closeRequested()
  signal backRequested()
  function tr(key) { return Strings.tr(lang, key) }

  readonly property var values: pilot.settings
  // The catalog entry of the chosen provider, or null (no catalog in the event).
  readonly property var provider: {
    const id = values ? values.provider : null
    for (const p of pilot.settingsProviders) if (p.id === id) return p
    return null
  }
  readonly property bool compat: provider !== null && provider.kind === "compat"
  readonly property string query: search.text.trim().toLowerCase()
  // false: only the basic rows (SettingsEvent.basic) and the button "Advanced settings". A search shows every row.
  property bool advanced: false
  // Shortcut fields by name (talk, dictate, stop, peek), for the recorder hooks of shell.qml.
  property var recorders: ({})
  // Voice id -> text of its running download or action.
  property var voiceBusy: ({})

  // While a search filters the rows, the panel keeps its height, so the search field does not move under the pointer.
  property real unfiltered: 0
  readonly property real rowsHeight: fields.implicitHeight
  onRowsHeightChanged: if (query.length === 0 && advanced) unfiltered = rowsHeight
  implicitHeight: header.height + 10 + searchBox.height + 10 + (query.length > 0 ? Math.max(unfiltered, rowsHeight) : rowsHeight) + 4

  function read(key) {
    if (!values) return null
    if (key.indexOf("keys.") === 0) return values.keys ? values.keys[key.slice(5)] : null
    return values[key] === undefined ? null : values[key]
  }
  function matches(spec) {
    if (!shown(spec.key)) return false
    if (query.length > 0) return SettingsEvent.haystack(spec).indexOf(query) >= 0
    return advanced || SettingsEvent.basic(spec.key)
  }
  // The key row only for a provider that takes a key; the address only for a local provider or Custom.
  function shown(key) {
    if (key === "providerKey") return provider !== null && provider.key !== "none"
    if (key === "baseUrl" && pilot.settingsProviders.length > 0) return provider !== null && provider.local
    return true
  }
  function modelError(text) {
    const errs = Object.assign({}, pilot.settingsErrors)
    errs.model = text
    pilot.settingsErrors = errs
  }
  function voiceMatches(v) { return query.length === 0 ? advanced : (v.name + " " + v.meta + " voice").toLowerCase().indexOf(query) >= 0 }
  function recorder(name) { return recorders[name] || null }
  function setQuery(text) { search.text = text }
  function stopRecording() {
    for (const name in recorders) recorders[name].cancel()
  }
  function setBusy(id, text) {
    const b = Object.assign({}, voiceBusy)
    if (text.length > 0) b[id] = text
    else delete b[id]
    voiceBusy = b
  }
  // Ends the busy text of each remove and sample; downloads keep theirs.
  function endActions() {
    const b = {}
    for (const id in voiceBusy) if (voiceBusy[id] !== "Removing" && voiceBusy[id] !== "Playing") b[id] = voiceBusy[id]
    voiceBusy = b
  }
  function voiceCommand(id, name) {
    if (!pilot.sendObj({ cmd: name, id: id })) return
    setBusy(id, name === "ensureModel" ? "Starting" : name === "removeModel" ? "Removing" : "Playing")
    if (name !== "ensureModel") busyEnd.restart()
  }
  // Keep the focused control, and a control that grows (an open dropdown), in view.
  function reveal(item) {
    // A focus catcher has no size: show the control around it.
    while (item && item.height < 20 && item !== fields) item = item.parent
    let i = item
    while (i && i !== fields) i = i.parent
    if (!i) return
    const p = item.mapToItem(fields, 0, 0)
    if (p.y < flick.contentY) flick.contentY = Math.max(0, p.y - 8)
    else if (p.y + item.height > flick.contentY + flick.height)
      flick.contentY = Math.max(0, Math.min(p.y + item.height + 8 - flick.height, fields.height - flick.height))
  }
  readonly property Item focused: Window.activeFocusItem
  onFocusedChanged: if (focused) reveal(focused)

  // A closed panel opens again with no search.
  onVisibleChanged: if (!visible) { search.text = ""; advanced = false }

  Keys.onEscapePressed: event => {
    if (search.text.length > 0) search.text = ""
    else root.closeRequested()
  }
  Keys.onPressed: event => {
    if (event.key === Qt.Key_F && (event.modifiers & Qt.ControlModifier)) {
      search.forceActiveFocus()
      event.accepted = true
    }
  }

  Connections {
    target: root.pilot
    // A `settings` event after a remove or a sample ends their busy text; a download ends with its last progress.
    function onSettingsChanged() { root.endActions() }
    function onModelProgress(p) {
      if (p.status === "done" || p.status === "ready" || p.status === "error") root.setBusy(p.id, "")
      else root.setBusy(p.id, p.total > 0 ? Math.floor(100 * p.received / p.total) + " %" : "Checking")
    }
  }
  // A sample or a remove that gets no answer does not leave the row busy.
  Timer {
    id: busyEnd
    interval: 8000
    onTriggered: root.endActions()
  }

  Item {
    id: header
    anchors { left: parent.left; right: parent.right; top: parent.top }
    height: 32

    // Quit Pilot: stops the widget, the daemon and the agent's desktop. The Talk or Dictate key starts them again.
    IconButton {
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      glyph: "close"
      label: "Quit Pilot"
      onClicked: quitProc.running = true
    }
    Process {
      id: quitProc
      command: ["systemctl", "--user", "--no-block", "stop", "pilot-shell.service", "pilot.service", "pilot-desk.service"]
    }

    IconButton {
      id: backBtn
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      size: 30
      filled: true
      glyph: "back"
      label: root.tr("panel.back")
      onClicked: root.backRequested()
    }
    Text {
      anchors.left: backBtn.right
      anchors.leftMargin: 10
      anchors.verticalCenter: parent.verticalCenter
      text: root.tr("settings.title")
      textFormat: Text.PlainText
      color: Theme.text
      font.family: Theme.font
      font.pixelSize: 14
      font.weight: Font.DemiBold
    }
  }

  Rectangle {
    id: searchBox
    anchors { left: parent.left; right: parent.right; top: header.bottom; topMargin: 10 }
    height: 36
    radius: 18
    visible: root.values !== null
    color: Theme.field
    border.color: search.activeFocus ? Theme.focus : Theme.border
    border.width: search.activeFocus ? 2 : 1

    TextInput {
      id: search
      anchors { left: parent.left; leftMargin: 16; right: parent.right; rightMargin: 16; verticalCenter: parent.verticalCenter }
      clip: true
      focus: true
      activeFocusOnTab: true
      maximumLength: 60
      color: Theme.text
      selectionColor: Theme.focus
      selectedTextColor: "#ffffff"
      font.family: Theme.font
      font.pixelSize: 12
      Accessible.name: root.tr("settings.search")
      onTextChanged: flick.contentY = 0

      Text {
        anchors.fill: parent
        verticalAlignment: Text.AlignVCenter
        visible: search.text.length === 0
        text: root.tr("settings.search")
        textFormat: Text.PlainText
        color: Theme.faint
        font: search.font
      }
    }
  }

  Text {
    anchors.top: header.bottom
    anchors.topMargin: 20
    anchors.horizontalCenter: parent.horizontalCenter
    visible: root.values === null
    text: root.pilot.connected ? root.tr("settings.loading") : root.tr("settings.off")
    textFormat: Text.PlainText
    color: Theme.faint
    font.family: Theme.font
    font.pixelSize: 13
  }

  Text {
    anchors.top: searchBox.bottom
    anchors.topMargin: 20
    anchors.horizontalCenter: parent.horizontalCenter
    visible: root.values !== null && fields.implicitHeight === 0
    text: root.tr("settings.noMatch")
    textFormat: Text.PlainText
    color: Theme.faint
    font.family: Theme.font
    font.pixelSize: 13
  }

  // The rows scroll when they are taller than the panel.
  Flickable {
    id: flick
    anchors { left: parent.left; right: parent.right; top: searchBox.bottom; bottom: parent.bottom; topMargin: 10 }
    contentHeight: fields.implicitHeight
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    visible: root.values !== null

    Column {
      id: fields
      width: parent.width
      spacing: 0

      Repeater {
        model: root.pilot.settingsGroups

        delegate: Column {
          id: group
          required property string modelData
          readonly property bool isVoice: modelData === "Voice"
          readonly property int shown: {
            let n = 0
            for (const s of root.pilot.settingsSchema) if (s.group === modelData && root.matches(s)) n++
            return n
          }
          readonly property int voicesShown: {
            if (!isVoice) return 0
            let n = 0
            for (const v of root.pilot.settingsVoices) if (root.voiceMatches(v)) n++
            return n
          }
          width: fields.width
          spacing: 6
          visible: shown > 0 || voicesShown > 0
          bottomPadding: 14

          Text {
            leftPadding: 6
            topPadding: 4
            text: group.modelData
            textFormat: Text.PlainText
            color: Theme.faint
            font.family: Theme.font
            font.pixelSize: 11
            font.weight: Font.DemiBold
            font.capitalization: Font.AllUppercase
            font.letterSpacing: 0.8
          }

          Repeater {
            model: root.pilot.settingsSchema.filter(s => s.group === group.modelData)

            delegate: SettingRow {
              id: row
              required property var modelData
              readonly property var spec: modelData
              readonly property var choices: root.pilot.settingsOptions[spec.key]
              visible: root.matches(spec)
              label: spec.label
              help: spec.help
              errorText: spec.key.indexOf("keys.") === 0 && control.item && control.item.hint ? control.item.hint
                : (root.pilot.settingsErrors[spec.key] || "")

              Loader {
                id: control
                readonly property var spec: row.spec
                readonly property var value: root.read(row.spec.key)
                readonly property var choices: row.choices
                width: parent.width
                sourceComponent: spec.key === "provider" && root.pilot.settingsProviders.length > 0 ? providerC
                  : spec.key === "providerKey" ? keyC
                  : spec.key === "baseUrl" && root.provider !== null ? baseUrlC
                  : spec.key === "model" && root.compat ? modelC
                  : spec.key.indexOf("keys.") === 0 ? shortcutC
                  : Array.isArray(choices) ? choiceC
                  : spec.type === "boolean" ? switchC
                  : spec.type === "number" ? stepperC
                  : textC
              }
            }
          }

          Text {
            visible: group.voicesShown > 0
            text: "Voices"
            textFormat: Text.PlainText
            color: Theme.faint
            leftPadding: 6
            topPadding: 4
            font.family: Theme.font
            font.pixelSize: 12
            font.weight: Font.DemiBold
          }

          Repeater {
            model: group.isVoice ? root.pilot.settingsVoices : []
            delegate: VoiceRow {
              required property var modelData
              voice: modelData
              visible: root.voiceMatches(modelData)
              commands: root.pilot.settingsCommands
              busy: root.voiceBusy[modelData.id] || ""
              onCommand: name => root.voiceCommand(modelData.id, name)
            }
          }
        }
      }

      PanelButton {
        visible: root.query.length === 0
        text: root.tr(root.advanced ? "settings.fewer" : "settings.advanced")
        onClicked: root.advanced = !root.advanced
      }
    }
  }

  Component {
    id: choiceC
    Dropdown {
      id: dd
      label: parent.spec.label
      options: parent.choices
      value: parent.value
      onPicked: v => root.pilot.setSetting(parent.spec.key, v)
      onOpened: Qt.callLater(root.reveal, dd)
    }
  }
  Component {
    id: providerC
    Dropdown {
      id: pd
      label: parent.spec.label
      options: SettingsEvent.providerChoices(root.pilot.settingsProviders, parent.choices)
      value: parent.value
      onPicked: v => root.pilot.setSetting("provider", v)
      onOpened: Qt.callLater(root.reveal, pd)
    }
  }
  Component {
    id: keyC
    Column {
      readonly property var p: root.provider
      width: parent.width
      spacing: 6
      TextSetting {
        label: "API key for " + (parent.p ? parent.p.name : "the provider")
        secret: true
        maxLength: 400
        savedText: "Key saved"
        value: parent.p !== null && root.pilot.settingsKeys[parent.p.id] === true
        onPicked: v => {
          if (parent.p === null) return
          if (v.length > 0) root.pilot.saveKey(parent.p.id, v)
          else root.pilot.removeKey(parent.p.id)
        }
      }
      // The key page of the provider (https only, checked in SettingsEvent.js) in the default browser.
      PanelButton {
        visible: parent.p !== null && parent.p.keyUrl.length > 0
        text: "Get a key"
        onClicked: Qt.openUrlExternally(parent.p.keyUrl)
      }
    }
  }
  Component {
    id: baseUrlC
    // Prefilled with the catalog address; that address again saves the default (empty).
    TextSetting {
      readonly property var p: root.provider
      label: parent.spec.label
      maxLength: 300
      value: typeof parent.value === "string" && parent.value.length > 0 ? parent.value : (p ? p.baseUrl : "")
      onPicked: v => root.pilot.setSetting("baseUrl", p && v === p.baseUrl ? "" : v)
    }
  }
  Component {
    id: modelC
    Column {
      id: mc
      readonly property var spec: parent.spec
      readonly property var value: parent.value
      readonly property var p: root.provider
      readonly property var list: p ? root.pilot.providerModels[p.id] : undefined
      readonly property bool needKey: p !== null && p.key === "required" && root.pilot.settingsKeys[p.id] !== true
      readonly property bool ready: !needKey && !!list && !list.loading && list.error.length === 0 && list.models.length > 0
      width: parent.width
      spacing: 6
      function load() { if (p !== null && !needKey && !list) root.pilot.requestModels(p.id) }
      Component.onCompleted: load()
      onPChanged: load()
      onNeedKeyChanged: load()

      Dropdown {
        id: md
        width: parent.width
        visible: mc.ready
        label: mc.spec.label
        options: mc.ready ? mc.list.models : []
        value: mc.value
        onPicked: v => root.pilot.setSetting("model", v)
        onOpened: Qt.callLater(root.reveal, md)
      }
      Text {
        width: parent.width
        visible: !mc.ready
        text: mc.needKey ? "Save a key for " + mc.p.name + " first."
          : !mc.list || mc.list.loading ? "Loading the models."
          : mc.list.error.length > 0 ? SettingsEvent.providerSays(mc.p.name, mc.list.error)
          : "The server lists no models. Type the model name."
        textFormat: Text.PlainText
        wrapMode: Text.Wrap
        color: mc.list && mc.list.error.length > 0 ? Theme.error : Theme.faint
        font.family: Theme.font
        font.pixelSize: 12
      }
      Row {
        width: parent.width
        spacing: 6
        PanelButton {
          id: refresh
          visible: !mc.needKey
          text: "Refresh"
          onClicked: root.pilot.requestModels(mc.p.id)
        }
        // Any model name of the allowed form; another form gets a plain error and no `set`.
        TextSetting {
          width: parent.width - (refresh.visible ? refresh.width + 6 : 0)
          label: "Model name"
          value: typeof mc.value === "string" ? mc.value : ""
          onPicked: v => {
            if (SettingsEvent.isModelId(v)) root.pilot.setSetting("model", v)
            else root.modelError("Type a model name of 1 to 200 letters, digits or . _ : / @ + -")
          }
        }
      }
    }
  }
  Component {
    id: switchC
    Item {
      height: 28
      Switch {
        anchors.right: parent.right
        label: parent.parent.spec.label
        value: parent.parent.value
        onPicked: v => root.pilot.setSetting(parent.parent.spec.key, v)
      }
    }
  }
  Component {
    id: stepperC
    Item {
      height: 28
      Stepper {
        anchors.right: parent.right
        label: parent.parent.spec.label
        range: parent.parent.choices || null
        value: parent.parent.value
        suffix: parent.parent.spec.key === "popupSeconds" ? " s" : ""
        onPicked: v => root.pilot.setSetting(parent.parent.spec.key, v)
      }
    }
  }
  Component {
    id: shortcutC
    ShortcutField {
      id: sc
      readonly property string name: parent.spec.key.slice(5)
      value: parent.value
      onStarted: {
        for (const n in root.recorders) if (root.recorders[n] !== sc) root.recorders[n].cancel()
      }
      onRecorded: combo => root.pilot.setSetting(parent.spec.key, combo)
      Component.onCompleted: root.recorders[name] = sc
      Component.onDestruction: if (root.recorders[name] === sc) delete root.recorders[name]
    }
  }
  Component {
    id: textC
    TextSetting {
      label: parent.spec.label
      secret: parent.spec.secret
      value: parent.value
      onPicked: v => root.pilot.setSetting(parent.spec.key, v)
    }
  }
}
