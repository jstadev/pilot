import QtQuick
import Quickshell
import Quickshell.Wayland

// Draws the Claude cursor on the user's desktop, on whichever monitor the agent acts on. One full-screen layer window per
// monitor (Variants over Quickshell.screens): a monitor that plugs in gets its window, one that leaves loses it. The daemon
// sends the point in desktop pixels, where the box around all monitors starts at 0,0 (SPEC.md "cursor"); each window
// maps it to its own monitor by that monitor's global position, so the cursor shows on the monitor that holds the point.
// The input mask is an empty region, so every click and scroll goes through to the windows below. A window is mapped
// only while the cursor shows on its monitor.
Scope {
  id: root

  required property var pilot

  property bool shown: false
  property bool glide: false
  property real tx: 0
  property real ty: 0
  property bool typing: false
  property bool pressed: false
  // The top-left corner of the box around all monitors (global compositor pixels): the daemon's point 0,0.
  readonly property real ox: Quickshell.screens.reduce((m, s) => Math.min(m, s.x), Quickshell.screens.length ? Quickshell.screens[0].x : 0)
  readonly property real oy: Quickshell.screens.reduce((m, s) => Math.min(m, s.y), Quickshell.screens.length ? Quickshell.screens[0].y : 0)
  signal ripple(real delay)

  function hide() {
    if (!shown) return
    shown = false
    typingTimer.stop()
    typing = false
    pressed = false
    fadeTail.restart()
  }

  Connections {
    target: root.pilot
    function onCursor(desktop, x, y, phase) {
      if (desktop !== "user") return
      if (phase === "hide") {
        root.hide()
        return
      }
      const moved = Math.abs(x - root.tx) > 0.5 || Math.abs(y - root.ty) > 0.5
      // The first point after a hide appears in place; later points glide.
      root.glide = root.shown
      root.tx = x
      root.ty = y
      root.shown = true
      hideTimer.restart()
      root.pressed = phase === "drag"
      if (phase === "click") root.ripple(root.glide && moved ? 230 : 0)
      if (phase === "type") {
        root.typing = true
        typingTimer.restart()
      }
    }
  }

  Timer { id: hideTimer; interval: 4000; onTriggered: root.hide() }
  Timer { id: typingTimer; interval: 1500; onTriggered: root.typing = false }
  Timer { id: fadeTail; interval: Theme.motion + 20 }

  Variants {
    model: Quickshell.screens

    PanelWindow {
      id: win

      required property var modelData

      screen: modelData
      // The agent point in this window: the point is relative to the box around all monitors, the window to its monitor.
      readonly property real lx: root.tx + root.ox - modelData.x
      readonly property real ly: root.ty + root.oy - modelData.y
      readonly property bool here: lx >= 0 && ly >= 0 && lx < modelData.width && ly < modelData.height

      visible: (root.shown || fadeTail.running) && here
      anchors { top: true; left: true; right: true; bottom: true }
      color: "transparent"
      exclusionMode: ExclusionMode.Ignore
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.namespace: Theme.ns + "-cursor"
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      mask: Region {}

      // Lock-on cursor: corner brackets that snap onto the target; a click punches them in (LockOnCursor.qml).
      LockOnCursor {
        id: lock
        name: root.pilot.agentTitle
        typing: root.typing
        pressed: root.pressed
        moving: glideX.running || glideY.running
        x: win.lx
        y: win.ly
        opacity: root.shown ? 1 : 0
        Behavior on x { enabled: root.glide; NumberAnimation { id: glideX; duration: 250; easing.type: Easing.OutCubic } }
        Behavior on y { enabled: root.glide; NumberAnimation { id: glideY; duration: 250; easing.type: Easing.OutCubic } }
        Behavior on opacity { NumberAnimation { duration: Theme.motion } }

        Connections {
          target: root
          function onRipple(delay) { if (win.here) lock.click(delay) }
        }
      }
    }
  }
}
