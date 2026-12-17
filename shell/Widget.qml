import QtQuick
import Quickshell
import Quickshell.Wayland
import Quickshell.Io

// Bottom-centre pill. A click on it opens the panel, which grows upward with
// the feed, a text field and the control buttons; the gear opens the settings
// in the same card. The window keeps a fixed size; its input mask follows the
// card, so the empty area lets clicks through.
PanelWindow {
  id: win

  required property var pilot
  // "pill", "panel" or "settings"
  property string view: "pill"
  readonly property bool expanded: view !== "pill"
  readonly property real cardHeight: card.height
  readonly property real bottomGap: 14

  readonly property int pillW: 360
  readonly property int pillH: 44
  readonly property int panelW: 440
  readonly property int panelH: 420
  readonly property int settingsMaxH: 820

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
  implicitWidth: panelW + 8
  implicitHeight: (view === "settings" ? settingsMaxH : expanded ? panelH : pillH) + 4
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Top
  WlrLayershell.namespace: Theme.ns + "-widget"
  WlrLayershell.keyboardFocus: expanded ? WlrKeyboardFocus.OnDemand : WlrKeyboardFocus.None
  mask: Region { item: card }

  function open() {
    settingsView.stopRecording()
    view = "panel"
    input.forceActiveFocus()
  }
  function close() {
    settingsView.stopRecording()
    view = "pill"
    input.text = ""
  }
  function recorder(name) { return settingsView.recorder(name) }
  function openSettings() {
    view = "settings"
    settingsView.forceActiveFocus()
    if (pilot.settings === null) pilot.sendObj({ cmd: "settings" })
  }
  function toggle() { expanded ? close() : open() }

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

  readonly property string placeholder: {
    if (!pilot.connected) return "Pilot is not running"
    if (pilot.voice === "transcribing") return "Transcribing"
    if (pilot.listening) return pilot.mode === "dictate" ? "Listening. Your words go to the focused window" : "Listening"
    if (pilot.agent === "thinking") return pilot.agentTitle + " is thinking"
    if (pilot.agent === "acting") return pilot.agentTitle + " is working"
    return "Press " + talkKeys + " and talk"
  }

  readonly property string talkKeys: {
    const k = pilot.settings && pilot.settings.keys ? pilot.settings.keys.talk : null
    return k !== null ? k.replace(/ \+ /g, "+").toLowerCase().replace(/(^|\+)(\w)/g, (m, a, b) => a + b.toUpperCase())
      : "Super+Alt+Space"
  }

  Timer {
    id: activeHold
    interval: 4000
    running: true
  }
  Connections {
    target: win.pilot
    function onActivity() { activeHold.restart() }
  }

  function kindColor(kind) {
    switch (kind) {
    case "partial": return Theme.dim
    case "error": return Theme.error
    case "action": return Theme.dim
    case "claude": return Theme.text
    default: return Theme.text
    }
  }

  Rectangle {
    id: card
    anchors.bottom: parent.bottom
    anchors.horizontalCenter: parent.horizontalCenter
    width: win.expanded ? win.panelW : win.pillW
    height: win.view === "settings" ? Math.min(win.settingsMaxH, settingsView.implicitHeight + 16 + win.pillH)
      : win.expanded ? win.panelH : win.pillH
    opacity: win.pillShown ? 1 : 0
    Behavior on opacity { NumberAnimation { duration: 250 } }
    radius: Theme.radius
    color: win.expanded || win.view === "settings" ? Theme.solid : Theme.glass
    border.color: Theme.border
    border.width: 1
    clip: true

    Behavior on width { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }
    Behavior on height { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }

    Keys.onEscapePressed: win.close()

    // ---------------------------------------------------------------- panel
    Item {
      id: panel
      anchors { left: parent.left; right: parent.right; top: parent.top; bottom: pill.top }
      anchors.margins: 12
      anchors.bottomMargin: 4
      opacity: win.view === "panel" ? 1 : 0
      visible: opacity > 0
      Behavior on opacity { NumberAnimation { duration: Theme.motion } }

      Item {
        id: header
        anchors { left: parent.left; right: parent.right; top: parent.top }
        height: 24

        Text {
          id: title
          anchors.left: parent.left
          anchors.verticalCenter: parent.verticalCenter
          text: "Pilot"
          color: Theme.text
          font.family: Theme.font
          font.pixelSize: 13
          font.weight: Font.DemiBold
        }

        Row {
          anchors.left: title.right
          anchors.leftMargin: 10
          anchors.verticalCenter: parent.verticalCenter
          spacing: 6

          StatusTag {
            visible: win.pilot.connected && win.pilot.agent !== "idle"
            text: win.pilot.agent === "acting" ? "Acting" : "Thinking"
            tint: Theme.accent
          }
          StatusTag { visible: win.pilot.connected && win.pilot.stt === "down"; text: "Speech offline"; tint: Theme.error }
          StatusTag { visible: win.pilot.connected && win.pilot.own === "down"; text: win.pilot.agentTitle + "'s desktop is down"; tint: Theme.error }
          StatusTag { visible: win.pilot.connected && win.pilot.session !== null; text: "Session active"; tint: Theme.dim }
        }

        // Quit Pilot: stops the widget, the daemon and the agent's desktop. The Talk or Dictate key starts them again.
        IconButton {
          id: quitBtn
          anchors.right: parent.right
          anchors.verticalCenter: parent.verticalCenter
          glyph: "close"
          Accessible.name: "Quit Pilot"
          onClicked: quitProc.running = true
        }
        Process {
          id: quitProc
          command: ["systemctl", "--user", "--no-block", "stop", "pilot-shell.service", "pilot.service", "pilot-desk.service"]
        }
        IconButton {
          id: closeBtn
          anchors.right: quitBtn.left
          anchors.rightMargin: 2
          anchors.verticalCenter: parent.verticalCenter
          glyph: "down"
          onClicked: win.close()
        }
        IconButton {
          anchors.right: closeBtn.left
          anchors.rightMargin: 2
          anchors.verticalCenter: parent.verticalCenter
          glyph: "gear"
          onClicked: win.openSettings()
        }
      }

      Rectangle {
        id: feedBox
        anchors { left: parent.left; right: parent.right; top: header.bottom; bottom: inputBox.top }
        anchors.topMargin: 8
        anchors.bottomMargin: 8
        radius: 10
        color: Theme.well

        ListView {
          id: feedView
          anchors.fill: parent
          anchors.margins: 10
          clip: true
          spacing: 8
          model: win.pilot.feed
          boundsBehavior: Flickable.StopAtBounds
          onCountChanged: Qt.callLater(positionViewAtEnd)
          onHeightChanged: Qt.callLater(positionViewAtEnd)

          delegate: FeedItem {
            required property string kind
            required property string text
            required property real at
            width: ListView.view.width
            itemKind: kind
            itemText: text
            itemAt: at
            agentName: win.pilot.agentTitle
            textLineHeight: win.pilot.lineHeight
          }
        }

        Text {
          anchors.centerIn: parent
          visible: feedView.count === 0
          width: parent.width - 40
          horizontalAlignment: Text.AlignHCenter
          wrapMode: Text.WordWrap
          text: win.pilot.connected ? "Press " + win.talkKeys + " and talk" : "Pilot is not running"
          textFormat: Text.PlainText
          color: Theme.faint
          font.family: Theme.font
          font.pixelSize: 13
        }
      }

      Rectangle {
        id: inputBox
        anchors { left: parent.left; right: parent.right; bottom: buttons.top }
        anchors.bottomMargin: 8
        height: 36
        radius: 10
        color: Theme.field
        border.color: input.activeFocus ? Theme.accentLine : Theme.border
        border.width: 1
        Behavior on border.color { ColorAnimation { duration: Theme.motion } }

        TextInput {
          id: input
          anchors.fill: parent
          anchors.leftMargin: 12
          anchors.rightMargin: 12
          verticalAlignment: TextInput.AlignVCenter
          color: Theme.text
          selectionColor: Theme.accent
          font.family: Theme.font
          font.pixelSize: 13
          maximumLength: 8000
          clip: true
          enabled: win.pilot.connected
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
            text: win.pilot.connected ? "Type a message to " + win.pilot.agentName : "Pilot is not running"
            textFormat: Text.PlainText
            color: Theme.faint
            font: input.font
          }
        }
      }

      Row {
        id: buttons
        anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
        height: 30
        spacing: 6

        PanelButton {
          text: win.pilot.listening ? "Mic on" : "Mic"
          active: win.pilot.listening
          enabled: win.pilot.connected
          onClicked: win.pilot.toggleListen()
        }
        PanelButton {
          text: win.pilot.mode === "agent" ? "Agent" : "Dictate"
          enabled: win.pilot.connected
          onClicked: win.pilot.toggleMode()
        }
        PanelButton {
          text: "Stop"
          enabled: win.pilot.connected
          onClicked: win.pilot.stop()
        }
        PanelButton {
          text: "New session"
          enabled: win.pilot.connected
          onClicked: win.pilot.newSession()
        }
        PanelButton {
          text: "Peek"
          active: win.pilot.peek
          enabled: win.pilot.connected
          onClicked: win.pilot.setPeek("toggle")
        }
      }
    }

    SettingsView {
      id: settingsView
      pilot: win.pilot
      anchors { left: parent.left; right: parent.right; top: parent.top; bottom: pill.top }
      anchors.margins: 12
      opacity: win.view === "settings" ? 1 : 0
      visible: opacity > 0
      Behavior on opacity { NumberAnimation { duration: Theme.motion } }
      onCloseRequested: win.close()
    }

    // ----------------------------------------------------------------- pill
    Item {
      id: pill
      anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
      height: win.pillH

      // Drag moves the widget; a click without a drag opens the panel. Pointer
      // coordinates inside a layer surface go stale while the compositor moves
      // it (the old bug: jumps and lag), so the position comes from Hyprland's
      // global cursor: pill = cursor - grab point.
      MouseArea {
        id: dragArea
        anchors.fill: parent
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
          if (!dragged && Math.abs(m.x - px) + Math.abs(m.y - py) < 5) return;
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
        onClicked: if (!dragged) win.toggle()
      }

      MicIndicator {
        id: mic
        anchors.left: parent.left
        anchors.leftMargin: 8
        anchors.verticalCenter: parent.verticalCenter
        connected: win.pilot.connected
        listening: win.pilot.listening
        voice: win.pilot.voice
        level: win.pilot.level
      }

      // A click on the mic starts or stops listening at once; the panel stays closed.
      MouseArea {
        anchors.fill: mic
        anchors.margins: -4
        cursorShape: Qt.PointingHandCursor
        onClicked: win.pilot.toggleListen()
      }

      Text {
        id: line
        anchors.left: mic.right
        anchors.leftMargin: 8
        anchors.right: stateBox.left
        anchors.rightMargin: 8
        anchors.verticalCenter: parent.verticalCenter
        readonly property bool hasLine: win.pilot.connected && win.pilot.lineText.length > 0
        text: hasLine ? win.pilot.lineText.replace(/\s+/g, " ") : win.placeholder
        color: hasLine ? win.kindColor(win.pilot.lineKind) : Theme.dim
        font.family: Theme.font
        font.pixelSize: 13
        font.italic: hasLine && win.pilot.lineKind === "partial"
        textFormat: Text.PlainText
        elide: hasLine && win.pilot.lineKind === "partial" ? Text.ElideLeft : Text.ElideRight
        maximumLineCount: 1
      }

      Row {
        id: stateBox
        anchors.right: gearBtn.left
        anchors.rightMargin: 4
        anchors.verticalCenter: parent.verticalCenter
        spacing: 6

        AgentDots {
          anchors.verticalCenter: parent.verticalCenter
          agentState: win.pilot.connected ? win.pilot.agent : "idle"
          showLabel: false
        }

        Rectangle {
          visible: win.pilot.connected
          anchors.verticalCenter: parent.verticalCenter
          height: 20
          width: modeText.implicitWidth + 14
          radius: 6
          color: win.pilot.mode === "dictate" ? Theme.accentSoft : Theme.hover
          Behavior on color { ColorAnimation { duration: Theme.motion } }
          Text {
            id: modeText
            anchors.centerIn: parent
            text: win.pilot.mode === "dictate" ? "Dictate" : "Agent"
            textFormat: Text.PlainText
            color: win.pilot.mode === "dictate" ? Theme.accent : Theme.dim
            font.family: Theme.font
            font.pixelSize: 11
            font.weight: Font.Medium
          }
        }
      }

      IconButton {
        id: gearBtn
        anchors.right: expandBtn.left
        anchors.verticalCenter: parent.verticalCenter
        glyph: "gear"
        onClicked: win.view === "settings" ? win.close() : win.openSettings()
      }

      IconButton {
        id: expandBtn
        anchors.right: parent.right
        anchors.rightMargin: 8
        anchors.verticalCenter: parent.verticalCenter
        glyph: win.expanded ? "down" : "up"
        onClicked: win.toggle()
      }
    }
  }
  ConfirmPill { runtime: win.pilot.runtime }
}
