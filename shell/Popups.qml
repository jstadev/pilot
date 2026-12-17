import QtQuick
import Quickshell
import Quickshell.Wayland
import Quickshell.Io

// Popups near the top centre of the user's screen. The action line replaces the
// previous one and fades 2.5 s after the last action; an answer stays
// popupSeconds (+1 s per 80 chars, max 20 s); a failure shows in red for
// popupSeconds. At most 2 show, the newest on top. The input mask is empty,
// so clicks go through. An answer is cut to the answerLength setting, and the
// text uses the lineHeight setting.
PanelWindow {
  id: win

  required property var pilot
  readonly property int maxShown: 2
  readonly property int cardW: 520
  property int nextId: 1

  visible: items.count > 0 || fadeTail.running
  // Drag a card to move the popups; the spot is saved in ~/.local/state/pilot/popup-pos.json.
  property real posX: screen ? (screen.width - implicitWidth) / 2 : 692
  property real posY: 10
  anchors.top: true
  anchors.left: true
  margins.top: Math.round(posY)
  margins.left: Math.round(posX)
  implicitWidth: cardW + 16
  implicitHeight: 260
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

  function push(kind, text, ms) {
    if (!pilot.popupsOn) return
    const until = Date.now() + ms
    if (kind === "action") {
      for (let i = 0; i < items.count; i++) {
        if (items.get(i).kind === "action") {
          items.setProperty(i, "text", text)
          items.setProperty(i, "until", until)
          if (i > 0) items.move(i, 0, 1)
          expiry.start()
          return
        }
      }
    }
    items.insert(0, { uid: nextId++, kind: kind, text: text, until: until })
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
    return Math.min(20, pilot.popupSeconds + Math.floor(text.length / 80)) * 1000
  }

  Connections {
    target: win.pilot
    function onAction(label) { win.push("action", label, 2500) }
    function onDone(ok, summary) {
      const answer = win.cut(summary)
      if (ok && answer.length > 0) win.push("answer", answer, win.answerMs(answer))
      else if (!ok) win.push("error", summary.length > 0 ? summary : win.pilot.agentTitle + " did not finish the task.", win.pilot.popupSeconds * 1000)
    }
    function onFailed(source, message) { win.push("error", message, win.pilot.popupSeconds * 1000) }
    function onPopupsOnChanged() { if (!win.pilot.popupsOn) items.clear() }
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

    add: Transition {
      ParallelAnimation {
        NumberAnimation { property: "opacity"; from: 0; to: 1; duration: 150 }
        NumberAnimation { property: "y"; from: -24; duration: 150; easing.type: Easing.OutCubic }
      }
    }
    remove: Transition {
      NumberAnimation { property: "opacity"; to: 0; duration: 250 }
    }
    displaced: Transition {
      NumberAnimation { property: "y"; duration: 150; easing.type: Easing.OutCubic }
    }
    move: Transition {
      NumberAnimation { property: "y"; duration: 150; easing.type: Easing.OutCubic }
    }

    delegate: Rectangle {
      id: pop
      required property string kind
      required property string text
      readonly property bool isError: kind === "error"
      readonly property bool isAnswer: kind === "answer"

      anchors.horizontalCenter: parent ? parent.horizontalCenter : undefined
      width: Math.min(win.cardW, body.implicitWidth + (tag.visible ? tag.width + 10 : 0) + 30)
      // The same padding above and below: Qt puts the extra space of a line height under each line, the last too.
      readonly property real leading: body.lineCount > 0 ? body.implicitHeight / body.lineCount * (1 - 1 / body.lineHeight) : 0
      height: Math.max(36, body.implicitHeight - leading + 20)
      radius: Theme.radius
      color: Theme.glass
      border.width: 1
      border.color: isError ? Theme.errorLine : isAnswer ? Theme.accentLine : Theme.border

      Text {
        id: tag
        visible: pop.kind !== "action"
        x: 15
        y: 10
        text: pop.isError ? "Error" : win.pilot.agentTitle
        textFormat: Text.PlainText
        color: pop.isError ? Theme.error : Theme.accent
        font.family: Theme.font
        font.pixelSize: 12
        font.weight: Font.DemiBold
      }

      Text {
        id: body
        x: tag.visible ? tag.x + tag.width + 10 : 15
        y: 10
        width: Math.min(implicitWidth, win.cardW - x - 15)
        text: pop.text
        textFormat: Text.PlainText
        wrapMode: Text.WordWrap
        maximumLineCount: pop.isAnswer ? 6 : 2
        elide: Text.ElideRight
        color: pop.isError ? Theme.error : pop.isAnswer ? Theme.text : Theme.dim
        font.family: Theme.font
        font.pixelSize: 13
        lineHeight: win.pilot.lineHeight
      }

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
        onDoubleClicked: { win.posX = (win.screen ? win.screen.width : 1920) / 2 - win.implicitWidth / 2; win.posY = 10; win.savePos() }
      }
    }
  }
}
