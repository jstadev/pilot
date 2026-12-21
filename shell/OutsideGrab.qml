import QtQuick
import Quickshell
import Quickshell.Hyprland

// Hyprland only (Widget.qml loads it when HYPRLAND_INSTANCE_SIGNATURE is set): while the panel is open, a click outside it
// sends `outside`.
Item {
  id: root

  property var target: null
  property bool armed: false
  signal outside()

  HyprlandFocusGrab {
    windows: root.target ? [root.target] : []
    active: root.armed
    onCleared: root.outside()
  }
}
