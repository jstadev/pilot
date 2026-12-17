import QtQuick
import Quickshell
import Quickshell.Wayland

// Live view of Claude's own desktop from the peek frames, above the widget.
// A click on the image switches between 640x360 and 1280x720.
PanelWindow {
  id: win

  required property var pilot
  required property var widget

  property bool large: false
  readonly property real headerH: 34
  readonly property real gap: 10
  // Large size shrinks to fit when the panel below is open.
  readonly property real roomH: (screen ? screen.height : 1080) - margins.bottom - headerH - 24
  readonly property real viewW: large ? Math.min(1280, Math.floor(roomH * 16 / 9)) : 640
  readonly property real viewH: Math.round(viewW * 9 / 16)

  visible: pilot.connected && pilot.peek
  onVisibleChanged: if (!visible) large = false
  anchors.bottom: true
  margins.bottom: widget.bottomGap + widget.cardHeight + gap
  implicitWidth: viewW + 2
  implicitHeight: viewH + headerH + 2
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Top
  WlrLayershell.namespace: Theme.ns + "-peek"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None

  Rectangle {
    anchors.fill: parent
    radius: Theme.radius
    color: Theme.glass
    border.color: Theme.border
    border.width: 1
    clip: true

    Item {
      id: header
      anchors { left: parent.left; right: parent.right; top: parent.top }
      height: win.headerH

      Rectangle {
        id: liveDot
        anchors.left: parent.left
        anchors.leftMargin: 14
        anchors.verticalCenter: parent.verticalCenter
        width: 7
        height: 7
        radius: 3.5
        color: win.pilot.own === "up" ? Theme.accent : Theme.faint
      }

      Text {
        anchors.left: liveDot.right
        anchors.leftMargin: 8
        anchors.verticalCenter: parent.verticalCenter
        text: win.pilot.agentTitle + "'s desktop"
        textFormat: Text.PlainText
        color: Theme.text
        font.family: Theme.font
        font.pixelSize: 13
        font.weight: Font.DemiBold
      }

      Rectangle {
        id: closeBtn
        anchors.right: parent.right
        anchors.rightMargin: 6
        anchors.verticalCenter: parent.verticalCenter
        width: 24
        height: 24
        radius: 12
        color: closeArea.pressed ? Theme.pressed : (closeArea.containsMouse ? Theme.hover : "transparent")
        Behavior on color { ColorAnimation { duration: 120 } }

        Rectangle { anchors.centerIn: parent; width: 11; height: 1.6; radius: 0.8; rotation: 45; color: Theme.dim; antialiasing: true }
        Rectangle { anchors.centerIn: parent; width: 11; height: 1.6; radius: 0.8; rotation: -45; color: Theme.dim; antialiasing: true }

        MouseArea {
          id: closeArea
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: win.pilot.setPeek(false)
        }
      }
    }

    Rectangle {
      id: view
      anchors { left: parent.left; right: parent.right; bottom: parent.bottom; top: header.bottom }
      anchors.margins: 1
      anchors.topMargin: 0
      color: Theme.peekBg
      radius: Theme.radius - 1

      Image {
        id: frame
        anchors.fill: parent
        source: win.pilot.peekPath.length > 0 ? "file://" + win.pilot.peekPath : ""
        cache: false
        asynchronous: false
        smooth: true
        mipmap: true
        fillMode: Image.PreserveAspectFit
      }

      // Frame pixels to view pixels.
      readonly property real fx: (width - frame.paintedWidth) / 2
      readonly property real fy: (height - frame.paintedHeight) / 2
      readonly property real fs: win.pilot.peekW > 0 ? frame.paintedWidth / win.pilot.peekW : 1

      ClaudeCursor {
        name: win.pilot.agentTitle
        visible: frame.status === Image.Ready && win.pilot.peekCx !== null && win.pilot.peekCy !== null
        x: view.fx + (win.pilot.peekCx || 0) * view.fs
        y: view.fy + (win.pilot.peekCy || 0) * view.fs
        size: 0.85
        showLabel: false
        Behavior on x { NumberAnimation { duration: 200; easing.type: Easing.OutCubic } }
        Behavior on y { NumberAnimation { duration: 200; easing.type: Easing.OutCubic } }
      }

      Text {
        anchors.centerIn: parent
        visible: frame.status !== Image.Ready
        text: win.pilot.own === "down" ? win.pilot.agentTitle + "'s desktop is not running" : "Waiting for the first frame"
        textFormat: Text.PlainText
        color: Theme.faint
        font.family: Theme.font
        font.pixelSize: 13
      }

      MouseArea {
        anchors.fill: parent
        cursorShape: Qt.PointingHandCursor
        onClicked: win.large = !win.large
      }
    }
  }
}
