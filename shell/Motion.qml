pragma Singleton

import QtQuick
import Quickshell
import Quickshell.Io

// The system setting for less motion (the freedesktop `enable-animations` key of GNOME-compatible desktops: false means
// reduce). The typing effect shows the whole text at once when it is true. Without gsettings it stays false.
Singleton {
  id: root

  property bool reduced: false

  Process {
    running: true
    command: ["sh", "-c", "gsettings get org.gnome.desktop.interface enable-animations 2>/dev/null && exec gsettings monitor org.gnome.desktop.interface enable-animations"]
    stdout: SplitParser {
      onRead: line => {
        const m = /(true|false)\s*$/.exec(line)
        if (m) root.reduced = m[1] === "false"
      }
    }
  }
}
