import QtQuick

// On and off switch. `value` is the current value from the daemon (null
// while unknown). A click or Space reports the other value; the knob moves
// with the next `settings` event.
Item {
  id: root

  property var value: null
  property string label: ""
  signal picked(bool value)

  readonly property bool on: value === true

  width: 38
  height: 28
  activeFocusOnTab: true
  Accessible.role: Accessible.CheckBox
  Accessible.name: label
  Accessible.checked: on

  function flip() { if (typeof value === "boolean") picked(!value) }

  Keys.onPressed: event => {
    if (event.key === Qt.Key_Space || event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
      root.flip()
      event.accepted = true
    }
  }

  // The focus ring sits outside the track.
  Rectangle {
    anchors.centerIn: track
    width: track.width + 6
    height: track.height + 6
    radius: height / 2
    color: "transparent"
    border.color: Theme.focus
    border.width: 2
    visible: root.activeFocus
  }

  Rectangle {
    id: track
    anchors.verticalCenter: parent.verticalCenter
    width: 34
    height: 20
    radius: 10
    opacity: typeof root.value === "boolean" ? 1 : 0.45
    color: root.on ? Theme.accent : (area.containsMouse ? Theme.pressed : Theme.hover)
    border.color: root.on ? "transparent" : Theme.border
    border.width: 1
    Behavior on color { ColorAnimation { duration: 150 } }

    Rectangle {
      width: 14
      height: 14
      radius: 7
      anchors.verticalCenter: parent.verticalCenter
      x: root.on ? parent.width - width - 3 : 3
      color: root.on ? Theme.inkOnAccent : Theme.dim
      Behavior on x { NumberAnimation { duration: 150; easing.type: Easing.OutCubic } }
    }
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: { root.forceActiveFocus(); root.flip() }
  }
}
