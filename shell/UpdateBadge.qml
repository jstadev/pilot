import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Wayland

// Bottom-right pill when deploy/update.sh check finds a newer main on GitHub.
// Refresh runs update.sh apply (a detached systemd-run unit, so it survives
// the restart of this shell). Later hides it until the next new version.
PanelWindow {
  id: win

  property var info: ({})
  property string dismissed: ""
  readonly property bool applying: runner.running || info.applying === true
  visible: info.available === true && (info.latest !== dismissed || applying)

  anchors.bottom: true
  anchors.right: true
  margins.bottom: 14
  margins.right: 14
  implicitWidth: card.width
  implicitHeight: card.height
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: Theme.ns + "-update"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None

  FileView {
    path: Quickshell.env("HOME") + "/.local/state/pilot/update.json"
    watchChanges: true
    onFileChanged: reload()
    onLoaded: { try { win.info = JSON.parse(text()) } catch (e) { win.info = {} } }
  }

  Process {
    id: runner
    command: ["systemd-run", "--user", "--collect", "--unit=pilot-apply-update",
      "/bin/bash", Quickshell.env("HOME") + "/.local/share/pilot/deploy/update.sh", "apply"]
  }

  Rectangle {
    id: card
    width: row.implicitWidth + 24
    height: 44
    radius: Theme.radius
    color: Theme.glass
    border.width: 1
    border.color: Theme.accentLine

    Row {
      id: row
      anchors.centerIn: parent
      spacing: 10

      Text {
        anchors.verticalCenter: parent.verticalCenter
        text: win.applying ? "Updating Pilot…" : "Pilot update"
        textFormat: Text.PlainText
        color: Theme.accent
        font.family: Theme.font
        font.pixelSize: 12
        font.weight: Font.DemiBold
      }
      Text {
        visible: !win.applying && !!win.info.notes
        anchors.verticalCenter: parent.verticalCenter
        width: Math.min(implicitWidth, 300)
        elide: Text.ElideRight
        text: win.info.notes || ""
        textFormat: Text.PlainText
        color: Theme.dim
        font.family: Theme.font
        font.pixelSize: 12
      }
      PanelButton {
        visible: !win.applying
        anchors.verticalCenter: parent.verticalCenter
        text: "Refresh"
        active: true
        onClicked: runner.running = true
      }
      PanelButton {
        visible: !win.applying
        anchors.verticalCenter: parent.verticalCenter
        text: "Later"
        onClicked: win.dismissed = win.info.latest
      }
    }
  }
}
