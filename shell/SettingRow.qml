import QtQuick

// One settings row as a glass capsule: the label on the left, the control on the right. The help shows only after a tap
// on the small (i) next to the label; an error of the daemon shows in red under the row text.
Rectangle {
  id: root

  property string label: ""
  property string help: ""
  property string errorText: ""
  property int controlWidth: 200
  property bool showHelp: false
  default property alias control: slot.data

  readonly property real topH: Math.max(32, name.height, slot.height) + 12

  width: parent ? parent.width : 0
  height: topH + col.height + (col.height > 0 ? 8 : 0)
  radius: 16
  color: Theme.field
  border.color: Theme.border
  border.width: 1

  Row {
    id: nameRow
    x: 14
    y: 6
    width: root.width - root.controlWidth - 14 - 12 - 8
    height: Math.max(32, name.height)
    spacing: 4

    Text {
      id: name
      anchors.verticalCenter: parent.verticalCenter
      width: Math.min(implicitWidth, nameRow.width - (info.visible ? info.width + 4 : 0))
      text: root.label
      textFormat: Text.PlainText
      color: Theme.text
      font.family: Theme.font
      font.pixelSize: 13
      font.weight: Font.Medium
      wrapMode: Text.WordWrap
    }
    IconButton {
      id: info
      anchors.verticalCenter: parent.verticalCenter
      visible: root.help.length > 0
      size: 22
      glyph: "info"
      tint: root.showHelp ? Theme.text : Theme.faint
      label: "Show help"
      onClicked: root.showHelp = !root.showHelp
    }
  }

  Item {
    id: slot
    x: root.width - root.controlWidth - 12
    y: 6 + Math.max(0, (Math.max(32, name.height) - Math.min(32, childrenRect.height)) / 2)
    width: root.controlWidth
    height: Math.max(28, childrenRect.height)
  }

  Column {
    id: col
    x: 14
    y: root.topH
    width: root.width - 28
    spacing: 4

    Text {
      width: parent.width
      visible: root.showHelp && root.help.length > 0
      text: root.help
      textFormat: Text.PlainText
      wrapMode: Text.WordWrap
      color: Theme.dim
      font.family: Theme.font
      font.pixelSize: 12
    }
    Text {
      width: parent.width
      visible: root.errorText.length > 0
      text: root.errorText
      textFormat: Text.PlainText
      wrapMode: Text.WordWrap
      color: Theme.error
      font.family: Theme.font
      font.pixelSize: 12
    }
  }
}
