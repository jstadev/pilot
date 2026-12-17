import QtQuick
import Quickshell
import Quickshell.Wayland

// Full-screen overlay that draws the Claude cursor on the user's desktop. The input
// mask is an empty region, so every click and scroll goes through to the
// windows below. Mapped only while the cursor shows.
PanelWindow {
  id: win

  required property var pilot

  property bool shown: false
  property bool glide: false
  property real tx: 0
  property real ty: 0

  visible: shown || fadeTail.running
  anchors { top: true; left: true; right: true; bottom: true }
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: Theme.ns + "-cursor"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
  mask: Region {}

  function hide() {
    if (!shown) return
    shown = false
    typingTimer.stop()
    cur.typing = false
    cur.pressed = false
    fadeTail.restart()
  }

  Connections {
    target: win.pilot
    function onCursor(desktop, x, y, phase) {
      if (desktop !== "user") return
      if (phase === "hide") {
        win.hide()
        return
      }
      const moved = Math.abs(x - win.tx) > 0.5 || Math.abs(y - win.ty) > 0.5
      // The first point after a hide appears in place; later points glide.
      win.glide = win.shown
      win.tx = x
      win.ty = y
      win.shown = true
      hideTimer.restart()
      cur.pressed = phase === "drag"
      if (phase === "click") ripple.play(win.glide && moved ? 230 : 0)
      if (phase === "type") {
        cur.typing = true
        typingTimer.restart()
      }
    }
  }

  Timer { id: hideTimer; interval: 4000; onTriggered: win.hide() }
  Timer { id: typingTimer; interval: 1500; onTriggered: cur.typing = false }
  Timer { id: fadeTail; interval: Theme.motion + 20 }

  Item {
    id: ripple
    x: win.tx
    y: win.ty
    property real r: 0

    function play(delay) {
      anim.stop()
      wait.duration = delay
      anim.start()
    }

    Rectangle {
      id: ring
      x: -ripple.r
      y: -ripple.r
      width: ripple.r * 2
      height: width
      radius: width / 2
      color: Theme.accentSoft
      border.color: Theme.accent
      border.width: 3
      opacity: 0

      // Thin white halo keeps the ring visible on any background.
      Rectangle {
        anchors.fill: parent
        anchors.margins: -1.5
        radius: width / 2
        color: "transparent"
        border.color: Theme.outline
        border.width: 1.5
      }
    }

    SequentialAnimation {
      id: anim
      PauseAnimation { id: wait; duration: 0 }
      ParallelAnimation {
        NumberAnimation { target: ripple; property: "r"; from: 6; to: 28; duration: 520; easing.type: Easing.OutCubic }
        NumberAnimation { target: ring; property: "opacity"; from: 1; to: 0; duration: 520; easing.type: Easing.InCubic }
      }
    }
  }

  ClaudeCursor {
    id: cur
    name: win.pilot.agentTitle
    x: win.tx
    y: win.ty
    opacity: win.shown ? 1 : 0
    Behavior on x { enabled: win.glide; NumberAnimation { duration: 250; easing.type: Easing.OutCubic } }
    Behavior on y { enabled: win.glide; NumberAnimation { duration: 250; easing.type: Easing.OutCubic } }
    Behavior on opacity { NumberAnimation { duration: Theme.motion } }
  }
}
