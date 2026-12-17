import QtQuick

Rectangle {
  property alias text: label.text
  property color tint: Theme.dim

  height: 18
  width: label.implicitWidth + 12
  radius: 5
  color: Qt.rgba(tint.r, tint.g, tint.b, 0.12)

  Text {
    id: label
    anchors.centerIn: parent
    color: parent.tint
    font.family: Theme.font
    font.pixelSize: 10
    font.weight: Font.Medium
  }
}
