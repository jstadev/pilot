import QtQuick

// A live capsule of the app window: a small glass capsule with a caption on top and a value under it. One tap changes
// the setting (`tapped`); a long press (`held`) opens the list of all values. Tab reaches it; Space and Enter tap.
// Children go in the value line (the popup size shows - and + there).
Rectangle {
  id: root

  property string caption: ""
  property string value: ""
  // The value shows in the accent colour (a switch that is on).
  property bool active: false
  property bool longPress: false
  default property alias extra: slot.data
  signal tapped()
  signal held()

  height: 54
  radius: 20
  activeFocusOnTab: true
  Accessible.role: Accessible.Button
  Accessible.name: caption + ": " + value
  color: area.pressed ? Theme.pressed : (area.containsMouse ? Theme.hover : Theme.field)
  border.color: root.activeFocus ? Theme.focus : Theme.border
  border.width: root.activeFocus ? 2 : 1
  Behavior on color { ColorAnimation { duration: 120 } }
  Keys.onPressed: event => {
    if (event.key === Qt.Key_Space || event.key === Qt.Key_Return || event.key === Qt.Key_Enter) { root.tapped(); event.accepted = true }
  }

  Column {
    anchors.centerIn: parent
    width: parent.width - 16
    spacing: 3

    Text {
      width: parent.width
      horizontalAlignment: Text.AlignHCenter
      text: root.caption
      textFormat: Text.PlainText
      color: Theme.faint
      font.family: Theme.font
      font.pixelSize: 11
      elide: Text.ElideRight
    }
    Item {
      width: parent.width
      height: 18
      Text {
        anchors.fill: parent
        visible: root.value.length > 0
        horizontalAlignment: Text.AlignHCenter
        verticalAlignment: Text.AlignVCenter
        text: root.value
        textFormat: Text.PlainText
        color: root.active ? Theme.accent : Theme.text
        font.family: Theme.font
        font.pixelSize: 12
        font.weight: Font.DemiBold
        elide: Text.ElideRight
      }
      Item {
        id: slot
        anchors.fill: parent
      }
    }
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    // The extra controls (- and +) sit above this area and take their own clicks.
    z: -1
    property bool long: false
    onPressed: { long = false; if (root.longPress) holdTimer.restart() }
    onReleased: { holdTimer.stop(); if (!long) root.tapped() }
    onCanceled: holdTimer.stop()
    Timer {
      id: holdTimer
      interval: 450
      onTriggered: { area.long = true; root.held() }
    }
  }
}
