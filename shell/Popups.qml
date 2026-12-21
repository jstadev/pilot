import QtQuick
import Quickshell
import Quickshell.Wayland
import Quickshell.Io

// The answer popup: a rounded liquid-glass card (radius 22) above the pill, with the Orb in the done colour as a dot on
// the left, the answer at the popupScale size, no title and no button but a small Copy while the pointer is on it. It
// fades in and rises 8 px, and fades out. The text types in word by word (28 ms a word, 1.2 s at most, a soft caret at
// the end; TypeText.qml); with the typingEffect setting off, or less motion on the system, it shows at once. Only the
// answer of a request shows: the summary of a `done` with ok true. No action, no text of the agent during a turn, no
// failure (the feed and `pilot tail` have those). The answer stays popupSeconds from the end of typing, plus 1 s per 15
// words. At most 2 show, the newest nearest the pill. A drag moves them. An answer is cut to the answerLength setting; the
// text uses the lineHeight setting, and popupScale sizes the text and the box.
PanelWindow {
  id: win

  required property var pilot
  readonly property int maxShown: 2
  readonly property real textScale: pilot.popupScale
  readonly property int cardW: Math.round(520 * textScale)
  property int nextId: 1

  // The typing effect: the setting, and not while the system asks for less motion.
  readonly property bool typingOn: !Motion.reduced && (pilot.settings && pilot.settings.typingEffect != null ? pilot.settings.typingEffect : true)
  readonly property int pillClear: 76
  // While the panel of the app window is open, its result card shows the answer: no popup on top of it.
  property bool panelOpen: false

  visible: items.count > 0 || fadeTail.running
  // Drag a card to move the popups; the spot is saved in ~/.local/state/pilot/popup-pos.json. Without a saved spot the
  // cards stand above the pill at the bottom centre of the screen.
  property real posX: screen ? (screen.width - implicitWidth) / 2 : 692
  property real posY: (screen ? screen.height : 1080) - implicitHeight - pillClear
  anchors.top: true
  anchors.left: true
  margins.top: Math.round(posY)
  margins.left: Math.round(Math.max(0, Math.min(posX, (screen ? screen.width : 1920) - implicitWidth)))
  implicitWidth: cardW + 24
  implicitHeight: Math.round(300 * textScale)
  color: "transparent"
  exclusionMode: ExclusionMode.Normal
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: Theme.ns + "-popups"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
  mask: Region { item: list.contentItem }

  FileView {
    id: posFile
    path: Quickshell.env("HOME") + "/.local/state/pilot/popup-pos.json"
    onLoaded: { try { const o = JSON.parse(text()); win.posX = o.x; win.posY = o.y } catch (e) {} }
  }
  function savePos() { posFile.setText(JSON.stringify({ x: Math.round(posX), y: Math.round(posY) })) }

  ListModel { id: items }

  // The time starts at the end of typing (the card sets `until` then); the first value is the longest typing plus the time.
  function push(text, ms) {
    if (!pilot.popupsOn || panelOpen) return
    items.insert(0, { uid: nextId++, text: text, until: Date.now() + 1400 + ms, ms: ms })
    while (items.count > maxShown) items.remove(items.count - 1)
    expiry.start()
  }

  // short: the first sentence, at most 15 words; normal: at most 3 sentences.
  function cut(text) {
    if (pilot.answerLength === "detailed") return text
    const sentences = text.replace(/\s+/g, " ").trim().match(/\S.*?(?:[.!?;…]+(?=\s|$)|$)/g) || [""]
    if (pilot.answerLength === "normal") return sentences.slice(0, 3).join(" ")
    const words = sentences[0].split(/\s+/)
    return words.length > 15 ? words.slice(0, 15).join(" ") + "…" : sentences[0]
  }

  function answerMs(text) {
    const words = text.split(/\s+/).filter(w => w.length > 0).length
    return Math.round((pilot.popupSeconds + words / 15) * 1000)
  }

  Connections {
    target: win.pilot
    function onDone(ok, summary) {
      const answer = win.cut(summary)
      if (ok && answer.length > 0) win.push(answer, win.answerMs(answer))
    }
    function onPopupsOnChanged() { if (!win.pilot.popupsOn) items.clear() }
  }

  Process { id: copyProc }
  // The text goes in as an argument of the shell, never inside the command text.
  function copyText(text) {
    copyProc.running = false
    copyProc.command = ["sh", "-c", "printf %s \"$1\" | wl-copy", "sh", text]
    copyProc.running = true
  }

  // Test hooks: `quickshell -p DIR ipc call popups shown` -> the texts on screen as a JSON list, newest first;
  // `partial` -> the text that the newest card has typed so far.
  IpcHandler {
    target: "popups"
    function shown(): string {
      const out = []
      for (let i = 0; i < items.count; i++) out.push(items.get(i).text)
      return JSON.stringify(out)
    }
    function partial(): string {
      const card = list.itemAtIndex(0)
      return JSON.stringify(card ? card.typed : null)
    }
  }

  // Runs only while a popup shows.
  Timer {
    id: expiry
    interval: 200
    repeat: true
    onTriggered: {
      const now = Date.now()
      for (let i = items.count - 1; i >= 0; i--)
        if (items.get(i).until <= now) items.remove(i)
      if (items.count === 0) {
        stop()
        fadeTail.restart()
      }
    }
  }

  // Keeps the window mapped while the last popup fades out.
  Timer { id: fadeTail; interval: 300 }

  ListView {
    id: list
    anchors.horizontalCenter: parent.horizontalCenter
    y: 4
    width: win.cardW
    height: parent.height - 8
    spacing: 8
    interactive: false
    model: items
    // The newest card stands nearest the pill.
    verticalLayoutDirection: ListView.BottomToTop

    add: Transition {
      NumberAnimation { property: "opacity"; from: 0; to: 1; duration: Motion.reduced ? 0 : 220 }
    }
    remove: Transition {
      NumberAnimation { property: "opacity"; to: 0; duration: Motion.reduced ? 0 : 250 }
    }
    displaced: Transition {
      NumberAnimation { property: "y"; duration: Motion.reduced ? 0 : 150; easing.type: Easing.OutCubic }
    }

    delegate: Item {
      id: pop
      required property int index
      required property string text
      required property real ms

      readonly property real s: win.textScale
      readonly property real padX: Math.round(16 * s)
      readonly property real padY: Math.round(12 * s)
      readonly property real dot: 22
      readonly property real gap: 10
      readonly property string typed: body.shown
      readonly property real natural: probe.advanceWidth
      anchors.horizontalCenter: parent ? parent.horizontalCenter : undefined
      width: Math.min(win.cardW, natural + 2 * padX + dot + gap + 6)
      height: Math.max(Math.round(40 * s), body.implicitHeight + 2 * padY)

      TextMetrics {
        id: probe
        text: pop.text
        font.family: Theme.font
        font.pixelSize: Math.round(13 * pop.s)
      }

      // The card rises 8 px while it fades in (the fade is the add transition of the list).
      Item {
        id: lift
        anchors.fill: parent
        transform: Translate { id: rise; y: 8 }
        Component.onCompleted: if (Motion.reduced) rise.y = 0; else riseIn.start()
        NumberAnimation { id: riseIn; target: rise; property: "y"; from: 8; to: 0; duration: 220; easing.type: Easing.OutCubic }

        Glass {
          id: glassCard
          anchors.fill: parent
          radius: 22
        }

        // The Orb in the done colour as a small dot: a core with a soft halo of two translucent rings.
        Item {
          id: doneDot
          width: 22
          height: 22
          anchors.left: parent.left
          anchors.leftMargin: pop.padX - 4
          anchors.verticalCenter: parent.verticalCenter
          readonly property color tint: "#4ade80"
          Repeater {
            model: 2
            Rectangle {
              required property int index
              anchors.centerIn: parent
              width: 12 + (index + 1) * 5
              height: width
              radius: width / 2
              color: doneDot.tint
              opacity: 0.12
            }
          }
          Rectangle {
            anchors.centerIn: parent
            width: 11
            height: 11
            radius: 5.5
            color: doneDot.tint
            Rectangle {
              x: 2
              y: 1.5
              width: 3.6
              height: 3.6
              radius: 1.8
              color: "#ffffff"
              opacity: 0.6
            }
          }
        }

        TypeText {
          id: body
          x: pop.padX + pop.dot + pop.gap - 4
          y: pop.padY
          width: pop.width - x - pop.padX
          full: pop.text
          effect: win.typingOn
          pixelSize: Math.round(13 * pop.s)
          lineHeight: win.pilot.lineHeight
          maximumLineCount: 6
          // The time of the popup counts from the end of typing.
          onFinished: items.setProperty(pop.index, "until", Date.now() + pop.ms)
        }

        // A small Copy while the pointer is on the card.
        IconButton {
          id: copyBtn
          z: 5
          anchors.right: parent.right
          anchors.top: parent.top
          anchors.margins: 6
          size: 22
          glyph: "copy"
          label: "Copy"
          opacity: hover.hovered ? 0.9 : 0
          visible: opacity > 0.01
          Behavior on opacity { NumberAnimation { duration: 120 } }
          onClicked: win.copyText(pop.text)
        }
        HoverHandler { id: hover }

      // Drag: layer-surface pointer coordinates go stale while the window moves,
      // so the position comes from Hyprland's global cursor (same as the pill).
      MouseArea {
        id: popDrag
        anchors.fill: parent
        cursorShape: pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor
        property real gx: 0
        property real gy: 0
        property bool dragging: false
        property bool waiting: false
        property bool again: false
        function ask() {
          if (waiting) { again = true; return }
          waiting = true; again = false
          hyprSock.connected = true
        }
        function place(cx, cy) {
          if (!dragging) return
          const sx = win.screen ? win.screen.x : 0, sy = win.screen ? win.screen.y : 0
          const sw = win.screen ? win.screen.width : 1920, sh = win.screen ? win.screen.height : 1080
          win.posX = Math.max(0, Math.min(sw - win.implicitWidth, cx - sx - gx))
          win.posY = Math.max(0, Math.min(sh - win.implicitHeight, cy - sy - gy))
        }
        onPressed: (m) => { const w = mapToItem(win.contentItem, m.x, m.y); gx = w.x; gy = w.y; dragging = true }
        onPositionChanged: if (pressed) ask()
        onReleased: { ask(); saveLater.restart() }
        Timer { id: saveLater; interval: 150; onTriggered: { popDrag.dragging = false; win.savePos() } }
        Socket {
          id: hyprSock
          path: Quickshell.env("XDG_RUNTIME_DIR") + "/hypr/" + Quickshell.env("HYPRLAND_INSTANCE_SIGNATURE") + "/.socket.sock"
          parser: SplitParser {
            splitMarker: ""
            onRead: data => {
              const m = /(-?[\d.]+),\s*(-?[\d.]+)/.exec(data)
              if (m) popDrag.place(parseFloat(m[1]), parseFloat(m[2]))
            }
          }
          onConnectionStateChanged: {
            if (connected) { write("cursorpos"); flush() }
            else { popDrag.waiting = false; if (popDrag.again) popDrag.ask() }
          }
        }
        onDoubleClicked: { win.posX = (win.screen ? win.screen.width : 1920) / 2 - win.implicitWidth / 2; win.posY = (win.screen ? win.screen.height : 1080) - win.implicitHeight - win.pillClear; win.savePos() }
      }
      }
    }
  }
}
