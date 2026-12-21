import QtQuick

Rectangle {
  id: root

  property alias text: label.text
  property bool active: false
  signal clicked()

  height: 30
  width: label.implicitWidth + 22
  radius: height / 2
  opacity: enabled ? 1 : 0.45
  color: active ? Theme.accentSoft
    : (area.pressed ? Theme.pressed : (area.containsMouse ? Theme.hover : Theme.field))
  border.color: active ? Theme.accentLine : Theme.border
  border.width: 1
  Behavior on color { ColorAnimation { duration: 150 } }

  Text {
    id: label
    anchors.centerIn: parent
    color: root.active ? Theme.accent : Theme.text
    font.family: Theme.font
    font.pixelSize: 12
    font.weight: Font.Medium
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    enabled: root.enabled
    cursorShape: Qt.PointingHandCursor
    onClicked: root.clicked()
  }
}
