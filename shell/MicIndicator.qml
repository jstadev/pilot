import QtQuick

// Mic state at the left of the pill: a round badge with a drawn mic, and a
// five-bar level meter while listening.
Row {
  id: root

  property bool connected: false
  property bool listening: false
  property string voice: "off"
  property real level: 0

  spacing: 6

  Rectangle {
    id: badge
    width: 28
    height: 28
    radius: 14
    anchors.verticalCenter: parent.verticalCenter
    color: !root.connected ? Theme.field
      : root.voice === "speech" ? Theme.accent
      : root.listening ? Theme.accentSoft : Theme.hover
    border.color: root.listening ? Theme.accent : Theme.border
    border.width: 1
    Behavior on color { ColorAnimation { duration: 150 } }

    readonly property color ink: !root.connected ? Theme.faint
      : root.voice === "speech" ? Theme.inkOnAccent : root.listening ? Theme.accent : Theme.dim

    // Mic cup (lower half of a ring), capsule and stand.
    Rectangle {
      x: 8.5; y: 10; width: 11; height: 8.5; radius: 5.5
      color: "transparent"
      border.color: badge.ink
      border.width: 1.4
    }
    Rectangle { x: 8; y: 9; width: 12; height: 5; color: badge.color }
    Rectangle { x: 11; y: 6; width: 6; height: 10; radius: 3; color: badge.ink }
    Rectangle { x: 13.3; y: 18.5; width: 1.4; height: 3; color: badge.ink }

    // Slow breathing while the speech engine transcribes.
    SequentialAnimation on opacity {
      running: root.voice === "transcribing"
      loops: Animation.Infinite
      onRunningChanged: if (!running) badge.opacity = 1
      NumberAnimation { to: 0.5; duration: 500; easing.type: Easing.InOutSine }
      NumberAnimation { to: 1; duration: 500; easing.type: Easing.InOutSine }
    }
  }

  Row {
    id: bars
    visible: root.listening
    anchors.verticalCenter: parent.verticalCenter
    spacing: 2
    Repeater {
      model: [0.55, 0.85, 1.0, 0.75, 0.5]
      Rectangle {
        required property real modelData
        anchors.verticalCenter: parent.verticalCenter
        width: 3
        radius: 1.5
        height: 3 + 15 * Math.min(1, root.level * 2.2) * modelData
        color: Theme.accent
        opacity: 0.55 + 0.45 * Math.min(1, root.level * 2.2)
        Behavior on height { NumberAnimation { duration: 90 } }
      }
    }
  }
}
