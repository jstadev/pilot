import QtQuick

// Agent state: nothing when idle, three soft dots while thinking, a steady
// orange pulse while acting, each with an optional label.
Row {
  id: root

  property string agentState: "idle"
  property bool showLabel: true

  visible: agentState !== "idle"
  spacing: 6

  Row {
    anchors.verticalCenter: parent.verticalCenter
    spacing: 3
    Repeater {
      model: 3
      Rectangle {
        required property int index
        width: 5
        height: 5
        radius: 2.5
        color: root.agentState === "acting" ? Theme.accent : Theme.dim
        opacity: 0.35
        SequentialAnimation on opacity {
          running: root.visible
          loops: Animation.Infinite
          PauseAnimation { duration: index * 160 }
          NumberAnimation { to: 1; duration: 320; easing.type: Easing.InOutSine }
          NumberAnimation { to: 0.35; duration: 320; easing.type: Easing.InOutSine }
          PauseAnimation { duration: (2 - index) * 160 }
        }
      }
    }
  }

  Text {
    visible: root.showLabel
    anchors.verticalCenter: parent.verticalCenter
    text: root.agentState === "acting" ? "Acting" : "Thinking"
    textFormat: Text.PlainText
    color: root.agentState === "acting" ? Theme.accent : Theme.dim
    font.family: Theme.font
    font.pixelSize: 11
  }
}
