import QtQuick
import Quickshell
import Quickshell.Wayland
import Quickshell.Io
import "Strings.js" as Strings

// Bottom-centre pill: a 52 x 28 glass capsule with the Orb (Orb.qml) and no text. A click on it opens one glass panel
// (460 px wide) that grows up from the pill: the "spotlight" with the message capsule, the latest result, four live
// capsules and a hint; the round "..." capsule turns the same panel into All settings (SettingsView.qml), and its Back
// arrow returns. Esc, or a click outside the panel, closes it back to the pill. The panel shows only results and the
// words of the user: no action, no reasoning, no error (the rule of the popups). The window keeps a fixed size; its input
// mask follows the card, so the empty area lets clicks through. For a blur behind the glass, add a Hyprland rule for the
// layer namespace: `layerrule = blur, pilot-widget`.
PanelWindow {
  id: win

  required property var pilot
  // "pill", "panel" (the spotlight) or "settings" (All settings)
  property string view: "pill"
  readonly property bool expanded: view !== "pill"
  readonly property real cardHeight: card.height
  readonly property real bottomGap: 14

  // The round wave button (Orb.qml).
  readonly property int pillW: 40
  readonly property int pillH: 40
  // Room under the card for the pill shadow, and above it for the tooltip.
  readonly property int shadowPad: 8
  readonly property int tipRoom: 34
  readonly property int panelW: 460
  readonly property int panelH: 580
  readonly property int settingsMaxH: 760

  // The UI language and the texts of the panel (Strings.js: English and Greek; another language gets English).
  readonly property string lang: Strings.code(pilot.settings && pilot.settings.uiLanguage != null ? pilot.settings.uiLanguage : "auto", Qt.locale().name)
  function tr(key) { return Strings.tr(lang, key) }
  // The typing effect: the setting, and not while the system asks for less motion.
  readonly property bool typingOn: !Motion.reduced && (pilot.settings && pilot.settings.typingEffect != null ? pilot.settings.typingEffect : true)

  // Pill "active": hide 4 s after the last event while the mic is off and
  // the agent is idle. Any event shows it again.
  readonly property bool pillShown: pilot.pillMode !== "active" || expanded || pilot.listening
    || pilot.agent !== "idle" || !pilot.connected || activeHold.running

  visible: pillShown || card.opacity > 0
  // The user drags the pill anywhere: pos.x -1 = centred. The window is as tall as the card's target size, and keeps the
  // card on screen when it opens upward near the top.
  PersistentProperties {
    id: pos
    reloadableId: "pilotPillPos"
    property real x: -1
    property real y: 14
  }
  readonly property real screenW: screen ? screen.width : 1920
  readonly property real screenH: screen ? screen.height : 1080
  anchors.bottom: true
  anchors.left: pos.x >= 0
  margins.left: Math.max(0, Math.min(pos.x, screenW - implicitWidth))
  margins.bottom: Math.max(0, Math.min(pos.y, screenH - implicitHeight))
  implicitWidth: panelW + 16
  implicitHeight: (view === "settings" ? settingsMaxH : expanded ? panelH : pillH + tipRoom) + 4 + shadowPad
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Top
  WlrLayershell.namespace: Theme.ns + "-widget"
  WlrLayershell.keyboardFocus: expanded ? WlrKeyboardFocus.OnDemand : WlrKeyboardFocus.None
  mask: Region { item: card }

  function open() {
    settingsView.stopRecording()
    view = "panel"
    focusInput.restart()
  }
  function close() {
    settingsView.stopRecording()
    langList.visible = false
    view = "pill"
    input.text = ""
  }
  function recorder(name) { return settingsView.recorder(name) }
  function openSettings() {
    langList.visible = false
    view = "settings"
    settingsView.forceActiveFocus()
    if (pilot.settings === null) pilot.sendObj({ cmd: "settings" })
  }
  function toggle() { expanded ? close() : open() }
  function searchSettings(text) { settingsView.setQuery(text) }
  // Back from All settings to the spotlight.
  function back() {
    settingsView.stopRecording()
    view = "panel"
    focusInput.restart()
  }
  Timer { id: focusInput; interval: 1; onTriggered: input.forceActiveFocus() }

  // Click outside: Hyprland grabs the pointer for the panel and reports a click elsewhere. Another compositor ends the
  // keyboard focus of the layer surface instead (the window turns inactive after it was active).
  Loader {
    id: grab
    active: (Quickshell.env("HYPRLAND_INSTANCE_SIGNATURE") || "").length > 0
    source: "OutsideGrab.qml"
    onLoaded: { item.target = win; item.armed = Qt.binding(() => win.expanded) }
  }
  Connections {
    target: grab.item
    ignoreUnknownSignals: true
    function onOutside() { win.close() }
  }
  // Without Hyprland: the layer surface lost the keyboard focus that it had, so the click went elsewhere.
  property bool wasActive: false
  readonly property bool winActive: card.Window.active
  onWinActiveChanged: {
    if (winActive) wasActive = true
    else if (wasActive && expanded) close()
  }
  onExpandedChanged: wasActive = false

  // Fills the text field and sends it, as Enter does.
  function submitText(text) {
    input.text = text
    return submit()
  }

  // Returns true when the daemon got the message.
  function submit() {
    let t = input.text.trim()
    if (pastedImages.length > 0)
      t = (t.length > 0 ? t : "Look at this image.") + "\n" + pastedImages.map(p => "[Pasted image: " + p + " — Read it]").join("\n")
    if (t.length === 0 || !pilot.sendText(t)) return false
    input.text = ""
    pastedImages = []
    return true
  }

  // Ctrl+V with an image on the clipboard: saved to ~/.local/state/pilot/paste/ and sent with the next message.
  property var pastedImages: []
  function pasteImage() {
    const f = Quickshell.env("HOME") + "/.local/state/pilot/paste/" + Date.now() + ".png"
    pasteProc.target = f
    pasteProc.command = ["sh", "-c", "wl-paste --list-types | grep -q '^image/' || exit 3; mkdir -p \"$(dirname \"$1\")\"; wl-paste -t image/png > \"$1\" || wl-paste -t \"$(wl-paste --list-types | grep -m1 '^image/')\" > \"$1\"", "sh", f]
    pasteProc.running = true
  }
  Process {
    id: pasteProc
    property string target: ""
    onExited: (code) => {
      if (code === 0) win.pastedImages = win.pastedImages.concat([target])
      else input.paste()
    }
  }

  // The Orb state: listening (red), working (yellow; the agent runs or the speech is transcribed), done (green for 3 s
  // after a finished request), else idle. Nothing shows an error or a click.
  property bool doneFlash: false
  property bool hoverHook: false
  readonly property string orbState: pilot.listening ? "listening"
    : pilot.agent !== "idle" || pilot.voice === "transcribing" ? "working"
    : doneFlash ? "done" : "idle"
  readonly property string orbTip: !pilot.connected ? "Pilot is not running"
    : orbState === "listening" ? "Listening"
    : orbState === "working" ? "Working"
    : orbState === "done" ? "Done" : "Idle"

  Timer {
    id: activeHold
    interval: 4000
    running: true
  }
  Connections {
    target: win.pilot
    function onActivity() { activeHold.restart() }
    function onDone(ok, summary) {
      if (!ok) return
      win.doneFlash = true
      doneHold.restart()
      if (summary.length > 0) win.addResult(summary)
    }
  }
  Timer {
    id: doneHold
    interval: 3000
    onTriggered: win.doneFlash = false
  }

  // ------------------------------------------------------------- results
  // The results of this session, newest first (at most 4: the card and three rows), each with the words of the user that
  // came before it, for "Run again". Only a `done` with ok true makes a result.
  ListModel { id: results }
  property string latest: ""
  // The text that the result card has typed so far.
  readonly property string cardShown: answer.shown
  property string lastAsk: ""
  readonly property int resultCount: results.count
  readonly property bool running: pilot.agent !== "idle" || pilot.voice === "transcribing"
  function addResult(text) {
    results.insert(0, { text: text, ask: lastAsk })
    while (results.count > 4) results.remove(results.count - 1)
    latest = text
  }
  Connections {
    target: win.pilot.feed
    function onRowsInserted(parent, first, last) {
      for (let i = first; i <= last; i++) {
        const e = win.pilot.feed.get(i)
        if (e && (e.kind === "you" || e.kind === "typed")) win.lastAsk = e.text
      }
    }
  }
  function runAgain() {
    if (results.count > 0 && results.get(0).ask.length > 0) pilot.sendText(results.get(0).ask)
  }
  Process { id: copyProc }
  // The text goes in as an argument of the shell, never inside the command text.
  function copyText(text) {
    copyProc.running = false
    copyProc.command = ["sh", "-c", "printf %s \"$1\" | wl-copy", "sh", text]
    copyProc.running = true
  }

  // ---------------------------------------------------- the live capsules
  readonly property var values: pilot.settings
  readonly property real popupScale: values && values.popupScale != null ? values.popupScale : 1.5
  readonly property string spoken: values && values.lang != null ? values.lang : "auto"
  readonly property bool voiceOn: values && values.voiceReply === true
  readonly property string langValue: {
    if (spoken === "el") return tr("cap.el")
    if (spoken === "mix") return tr("cap.mix")
    if (spoken === "auto") return tr("cap.auto")
    const list = pilot.settingsOptions.lang || []
    for (const o of list) if (o.value === spoken) return o.label
    return spoken
  }
  function tapVoice() { if (values) pilot.setSetting("voiceReply", !voiceOn) }
  // Greek, Greek and English, Auto in turn; any other language goes to Greek first.
  function tapLanguage() {
    if (!values) return
    const next = spoken === "el" ? "mix" : spoken === "mix" ? "auto" : "el"
    pilot.setSetting("lang", next)
  }
  function stepPopup(d) {
    if (!values) return
    const n = Math.max(0.8, Math.min(2.0, Math.round(popupScale * 10 + d) / 10))
    if (n !== popupScale) pilot.setSetting("popupScale", Number(n.toFixed(1)))
  }
  function tapMode() { pilot.toggleMode() }
  // Test hook of shell.qml: the same path as a tap on the capsule.
  function tap(name) {
    if (name === "voice") tapVoice()
    else if (name === "language") tapLanguage()
    else if (name === "popup+") stepPopup(1)
    else if (name === "popup-") stepPopup(-1)
    else if (name === "mode") tapMode()
    else if (name === "more") openSettings()
    else if (name === "langlist") langList.visible = true
    else if (name === "copy") copyText(latest)
    else if (name === "again") runAgain()
    else if (name === "back") back()
    else if (name === "stop") pilot.stop()
    else return false
    return true
  }

  // --------------------------------------------------------------- the card
  Item {
    id: card
    anchors.bottom: parent.bottom
    anchors.bottomMargin: win.shadowPad
    anchors.horizontalCenter: parent.horizontalCenter
    width: win.expanded ? win.panelW : win.pillW
    height: win.view === "settings" ? Math.min(win.settingsMaxH, settingsView.implicitHeight + 28)
      : win.expanded ? spot.implicitHeight + 28 : win.pillH
    opacity: win.pillShown ? 1 : 0
    Behavior on opacity { NumberAnimation { duration: 250 } }
    Behavior on width { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }
    Behavior on height { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }

    // The pill draws itself in the Orb below; the glass shows only for the panel and the settings.
    Glass {
      anchors.fill: parent
      radius: win.expanded ? 26 : 14
      opacity: win.expanded ? 1 : 0
      visible: opacity > 0.01
      Behavior on opacity { NumberAnimation { duration: Theme.motion } }
    }

    // ------------------------------------------------------- the spotlight
    FocusScope {
      id: spot
      x: 14
      y: 14
      width: parent.width - 28
      height: parent.height - 28
      implicitHeight: spotCol.implicitHeight
      opacity: win.view === "panel" ? 1 : 0
      visible: opacity > 0
      clip: true
      Behavior on opacity { NumberAnimation { duration: Theme.motion } }
      Keys.onEscapePressed: win.close()

      Column {
        id: spotCol
        width: parent.width
        spacing: 12

        // The message capsule: the Orb, the field, and the mic (or Stop while a request runs).
        Rectangle {
          id: msgBar
          width: parent.width
          height: 46
          radius: 23
          color: Theme.field
          border.color: input.activeFocus ? Theme.focus : Theme.border
          border.width: input.activeFocus ? 2 : 1
          Behavior on border.color { ColorAnimation { duration: Theme.motion } }

          Orb {
            id: headOrb
            glass: false
            anchors.left: parent.left
            anchors.leftMargin: 8
            anchors.verticalCenter: parent.verticalCenter
            orbState: win.orbState
            connected: win.pilot.connected
            level: win.pilot.level
          }

          TextInput {
            id: input
            anchors { left: headOrb.right; leftMargin: 6; right: micSlot.left; rightMargin: 6; verticalCenter: parent.verticalCenter }
            height: parent.height
            verticalAlignment: TextInput.AlignVCenter
            color: Theme.text
            selectionColor: Theme.focus
            selectedTextColor: "#ffffff"
            font.family: Theme.font
            font.pixelSize: 14
            maximumLength: 8000
            clip: true
            activeFocusOnTab: true
            enabled: win.pilot.connected
            Accessible.name: win.tr("panel.typeMessage")
            Keys.onReturnPressed: win.submit()
            Keys.onEnterPressed: win.submit()
            Keys.onEscapePressed: win.close()
            Keys.onPressed: (e) => {
              if (e.key === Qt.Key_V && (e.modifiers & Qt.ControlModifier)) { win.pasteImage(); e.accepted = true }
              else if (e.key === Qt.Key_Backspace && input.text.length === 0 && win.pastedImages.length > 0) {
                win.pastedImages = win.pastedImages.slice(0, -1); e.accepted = true
              }
            }

            Text {
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              visible: win.pastedImages.length > 0
              text: win.pastedImages.length === 1 ? "🖼 1 image" : "🖼 " + win.pastedImages.length + " images"
              textFormat: Text.PlainText
              color: Theme.accent
              font.family: Theme.font
              font.pixelSize: 12
            }

            Text {
              anchors.fill: parent
              verticalAlignment: Text.AlignVCenter
              visible: input.text.length === 0 && win.pastedImages.length === 0
              text: win.pilot.connected ? win.tr("panel.typeMessage") : "Pilot is not running"
              textFormat: Text.PlainText
              color: Theme.faint
              font: input.font
              elide: Text.ElideRight
            }
          }

          // Mic (tap to start, tap to stop; or hold, and let go to stop) and, while a request runs, the round Stop.
          Item {
            id: micSlot
            anchors.right: parent.right
            anchors.rightMargin: 6
            anchors.verticalCenter: parent.verticalCenter
            width: 34
            height: 34

            IconButton {
              id: stopBtn
              anchors.fill: parent
              size: 34
              solid: true
              glyph: "stop"
              label: win.tr("panel.stop")
              opacity: win.running ? 1 : 0
              visible: opacity > 0.01
              Behavior on opacity { NumberAnimation { duration: Theme.motion } }
              onClicked: win.pilot.stop()
            }
            IconButton {
              id: micBtn
              anchors.fill: parent
              size: 34
              filled: true
              glyph: "mic"
              label: win.tr("panel.mic")
              tint: win.pilot.listening ? "#ff5a5f" : Theme.dim
              opacity: win.running ? 0 : 1
              visible: opacity > 0.01 && win.pilot.connected
              Behavior on opacity { NumberAnimation { duration: Theme.motion } }
              // A tap toggles; a press held for 0.45 s listens while it lasts.
              onClicked: win.pilot.toggleListen()
              MouseArea {
                anchors.fill: parent
                property bool wasOn: false
                property real at: 0
                cursorShape: Qt.PointingHandCursor
                onPressed: { wasOn = win.pilot.listening; at = Date.now(); if (!wasOn) win.pilot.toggleListen() }
                onReleased: { if (wasOn || Date.now() - at > 450) win.pilot.toggleListen() }
              }
            }
          }
        }

        // The latest result as a card, and the earlier ones as rows.
        Column {
          id: resultCol
          width: parent.width
          spacing: 8
          visible: win.resultCount > 0 || win.running

          Text {
            width: parent.width
            leftPadding: 6
            visible: win.lastAsk.length > 0
            text: win.lastAsk
            textFormat: Text.PlainText
            color: Theme.faint
            font.family: Theme.font
            font.pixelSize: 11
            elide: Text.ElideRight
            maximumLineCount: 1
          }

          Rectangle {
            id: resultCard
            width: parent.width
            height: Math.max(64, Math.min(230, answer.implicitHeight + 28 + (win.resultCount > 0 ? 34 : 0)))
            radius: 18
            color: Theme.well
            border.color: Theme.border
            border.width: 1
            clip: true
            Behavior on height { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }

            TypeText {
              id: answer
              x: 16
              y: 14
              width: parent.width - 32
              height: Math.min(implicitHeight, 230 - 28 - 34)
              full: win.latest
              effect: win.typingOn
              pixelSize: Math.round(13 * win.popupScale)
              lineHeight: win.pilot.lineHeight
              maximumLineCount: 9
              visible: win.resultCount > 0
            }

            // The thin shimmer while a request runs: a soft light passes over the card.
            Rectangle {
              id: shimmer
              visible: win.running
              y: 0
              width: 90
              height: parent.height
              x: -width
              gradient: Gradient {
                orientation: Gradient.Horizontal
                GradientStop { position: 0; color: Qt.rgba(1, 1, 1, 0) }
                GradientStop { position: 0.5; color: Qt.rgba(1, 1, 1, Theme.dark ? 0.10 : 0.35) }
                GradientStop { position: 1; color: Qt.rgba(1, 1, 1, 0) }
              }
              SequentialAnimation on x {
                running: win.running
                loops: Animation.Infinite
                NumberAnimation { from: -90; to: resultCard.width; duration: 1400; easing.type: Easing.InOutSine }
                PauseAnimation { duration: 300 }
              }
            }

            Row {
              anchors.right: parent.right
              anchors.rightMargin: 8
              anchors.bottom: parent.bottom
              anchors.bottomMargin: 6
              spacing: 2
              visible: win.resultCount > 0
              IconButton {
                id: copyBtn
                property bool copied: false
                glyph: copied ? "check" : "copy"
                label: win.tr("panel.copy")
                onClicked: { win.copyText(win.latest); copied = true; copyDone.restart() }
                Timer { id: copyDone; interval: 1200; onTriggered: copyBtn.copied = false }
              }
              IconButton {
                glyph: "again"
                label: win.tr("panel.again")
                enabled: results.count > 0 && results.get(0).ask.length > 0
                opacity: enabled ? 1 : 0.4
                onClicked: win.runAgain()
              }
            }
          }

          Repeater {
            model: results
            delegate: Rectangle {
              id: prev
              required property int index
              required property string text
              property bool open: false
              visible: index > 0
              width: resultCol.width
              height: !visible ? 0 : Math.max(32, rowText.implicitHeight + 14)
              radius: 14
              color: prevArea.containsMouse ? Theme.hover : Theme.field
              border.color: Theme.border
              border.width: 1
              clip: true
              Behavior on height { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }

              Text {
                id: rowText
                x: 14
                y: 7
                width: parent.width - 28
                text: prev.text
                textFormat: Text.PlainText
                wrapMode: prev.open ? Text.Wrap : Text.NoWrap
                elide: prev.open ? Text.ElideNone : Text.ElideRight
                color: Theme.dim
                font.family: Theme.font
                font.pixelSize: 12
                lineHeight: 1.3
              }
              MouseArea {
                id: prevArea
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: prev.open = !prev.open
              }
            }
          }
        }

        // Nothing to show yet.
        Text {
          width: parent.width
          height: 40
          visible: win.resultCount === 0 && !win.running
          horizontalAlignment: Text.AlignHCenter
          verticalAlignment: Text.AlignVCenter
          text: win.pilot.connected ? win.tr("panel.empty") : "Pilot is not running"
          textFormat: Text.PlainText
          color: Theme.faint
          font.family: Theme.font
          font.pixelSize: 13
        }

        // The four live capsules, and the round "..." that opens All settings.
        Row {
          id: caps
          width: parent.width
          spacing: 6
          readonly property real w: (width - 4 * spacing - 38) / 4

          Capsule {
            width: caps.w
            caption: win.tr("cap.voice")
            value: win.values ? win.tr(win.voiceOn ? "cap.on" : "cap.off") : ""
            active: win.voiceOn
            onTapped: win.tapVoice()
          }
          Capsule {
            id: langCap
            width: caps.w
            caption: win.tr("cap.language")
            value: win.values ? win.langValue : ""
            longPress: true
            onTapped: win.tapLanguage()
            onHeld: langList.visible = !langList.visible
          }
          Capsule {
            width: caps.w
            caption: win.tr("cap.popup")
            Row {
              anchors.centerIn: parent
              spacing: 6
              Rectangle {
                width: 22; height: 18; radius: 9
                color: minus.containsMouse ? Theme.hover : "transparent"
                Text {
                  anchors.centerIn: parent
                  text: "−"
                  color: win.popupScale > 0.8 ? Theme.text : Theme.faint
                  font.family: Theme.font; font.pixelSize: 14; font.weight: Font.DemiBold
                }
                MouseArea { id: minus; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: win.stepPopup(-1) }
              }
              Text {
                anchors.verticalCenter: parent.verticalCenter
                text: win.values ? win.popupScale.toFixed(1) + "×" : ""
                textFormat: Text.PlainText
                color: Theme.text
                font.family: Theme.font; font.pixelSize: 13; font.weight: Font.DemiBold
              }
              Rectangle {
                width: 22; height: 18; radius: 9
                color: plus.containsMouse ? Theme.hover : "transparent"
                Text {
                  anchors.centerIn: parent
                  text: "+"
                  color: win.popupScale < 2.0 ? Theme.text : Theme.faint
                  font.family: Theme.font; font.pixelSize: 14; font.weight: Font.DemiBold
                }
                MouseArea { id: plus; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: win.stepPopup(1) }
              }
            }
            onTapped: {}
          }
          Capsule {
            width: caps.w
            caption: win.tr("cap.mode")
            value: win.tr(win.pilot.mode === "agent" ? "panel.agent" : "panel.dictate")
            onTapped: win.tapMode()
          }
          IconButton {
            anchors.verticalCenter: parent.verticalCenter
            size: 38
            filled: true
            glyph: "dots"
            label: win.tr("panel.all")
            onClicked: win.openSettings()
          }
        }

        // The hint: one grey line that rotates among three examples.
        Text {
          id: hint
          width: parent.width
          horizontalAlignment: Text.AlignHCenter
          wrapMode: Text.Wrap
          text: win.tr("hint." + (hintAt + 1))
          textFormat: Text.PlainText
          color: Theme.faint
          font.family: Theme.font
          font.pixelSize: 11
          property int hintAt: 0
          Timer {
            interval: 9000
            running: win.view === "panel"
            repeat: true
            onTriggered: fade.restart()
          }
          SequentialAnimation {
            id: fade
            NumberAnimation { target: hint; property: "opacity"; to: 0; duration: 250 }
            ScriptAction { script: hint.hintAt = (hint.hintAt + 1) % 3 }
            NumberAnimation { target: hint; property: "opacity"; to: 1; duration: 250 }
          }
        }
      }

      // All languages, after a long press on the Language capsule.
      Rectangle {
        id: langList
        visible: false
        z: 10
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: parent.bottom
        anchors.bottomMargin: 74
        width: Math.min(parent.width, 260)
        height: Math.min(langView.contentHeight, 6 * 30) + 10
        radius: 16
        color: Theme.solid
        border.color: Theme.border
        border.width: 1
        onVisibleChanged: if (visible) langView.forceActiveFocus()

        ListView {
          id: langView
          anchors.fill: parent
          anchors.margins: 5
          clip: true
          boundsBehavior: Flickable.StopAtBounds
          model: win.pilot.settingsOptions.lang || []
          Keys.onEscapePressed: event => { langList.visible = false; event.accepted = true }
          onActiveFocusChanged: if (!activeFocus) langList.visible = false
          delegate: Rectangle {
            required property var modelData
            required property int index
            width: ListView.view.width
            height: 30
            radius: 10
            color: area.containsMouse || ListView.isCurrentItem ? Theme.hover : "transparent"
            border.color: modelData.value === win.spoken ? Theme.focus : "transparent"
            border.width: 1
            Text {
              anchors { left: parent.left; leftMargin: 10; right: parent.right; rightMargin: 10; verticalCenter: parent.verticalCenter }
              text: parent.modelData.label
              textFormat: Text.PlainText
              color: Theme.text
              font.family: Theme.font
              font.pixelSize: 12
              elide: Text.ElideRight
            }
            MouseArea {
              id: area
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: { win.pilot.setSetting("lang", parent.modelData.value); langList.visible = false }
            }
          }
        }
      }
    }

    // ----------------------------------------------------------- All settings
    SettingsView {
      id: settingsView
      pilot: win.pilot
      lang: win.lang
      x: 14
      y: 14
      width: parent.width - 28
      height: parent.height - 28
      opacity: win.view === "settings" ? 1 : 0
      visible: opacity > 0
      Behavior on opacity { NumberAnimation { duration: Theme.motion } }
      onCloseRequested: win.close()
      onBackRequested: win.back()
    }

    // A click on the pill opens the panel; a drag moves it. Pointer coordinates inside a layer surface go stale while
    // the compositor moves it (the old bug: jumps and lag), so the position comes from Hyprland's global cursor:
    // pill = cursor - grab point.
    MouseArea {
      id: dragArea
      enabled: !win.expanded
      z: -1
      x: 0
      y: 0
      width: parent.width
      height: parent.height
      hoverEnabled: true
      cursorShape: dragged ? Qt.ClosedHandCursor : Qt.PointingHandCursor
      property real px: 0
      property real py: 0
      property real gx: 0
      property real gy: 0
      property bool dragged: false
      property bool waiting: false
      property bool again: false
      function ask() {
        if (waiting) { again = true; return }
        waiting = true; again = false
        hyprSock.connected = true
      }
      function place(cx, cy) {
        if (!dragged) return
        const sx = win.screen ? win.screen.x : 0, sy = win.screen ? win.screen.y : 0
        pos.x = Math.max(0, Math.min(cx - sx - gx, win.screenW - win.implicitWidth))
        pos.y = Math.max(0, Math.min(win.screenH - win.implicitHeight - (cy - sy - gy), win.screenH - win.implicitHeight))
      }
      onPressed: (m) => {
        px = m.x; py = m.y; dragged = false
        const w = mapToItem(win.contentItem, m.x, m.y); gx = w.x; gy = w.y
      }
      onPositionChanged: (m) => {
        // hoverEnabled sends moves with no button down too: only a pressed pointer drags (the pill ran from the cursor).
        if (!pressed) return;
        if (!dragged && Math.abs(m.x - px) + Math.abs(m.y - py) < 8) return;
        if (!dragged && pos.x < 0) pos.x = win.margins.left + (win.screenW - win.implicitWidth) / 2;
        dragged = true;
        ask()
      }
      onReleased: if (dragged) ask()
      Socket {
        id: hyprSock
        path: Quickshell.env("XDG_RUNTIME_DIR") + "/hypr/" + Quickshell.env("HYPRLAND_INSTANCE_SIGNATURE") + "/.socket.sock"
        parser: SplitParser {
          splitMarker: ""
          onRead: data => {
            const m = /(-?[\d.]+),\s*(-?[\d.]+)/.exec(data)
            if (m) dragArea.place(parseFloat(m[1]), parseFloat(m[2]))
          }
        }
        onConnectionStateChanged: {
          if (connected) { write("cursorpos"); flush() }
          else {
            dragArea.waiting = false
            if (dragArea.again) dragArea.ask()
          }
        }
      }
      onClicked: if (!dragged && !win.expanded) win.open()
    }
  }

  // The pill: the Orb sits where the card is; the card is as big as the pill while the panel is closed.
  Orb {
    id: orb
    anchors.bottom: card.bottom
    anchors.horizontalCenter: card.horizontalCenter
    orbState: win.orbState
    connected: win.pilot.connected
    level: win.pilot.level
    hovered: (dragArea.containsMouse || win.hoverHook) && !dragArea.dragged && !win.expanded
    tip: win.orbTip
    opacity: win.pillShown && !win.expanded ? 1 : 0
    visible: opacity > 0.01
    Behavior on opacity { NumberAnimation { duration: 250 } }
  }
}
