import QtQuick

// One settings row: the label on the left, the control on the right, the
// help under both, and an optional red error line under the help.
Item {
  id: root

  property string label: ""
  property string help: ""
  property string errorText: ""
  property int controlWidth: 236
  default property alias control: slot.data

  width: parent ? parent.width : 0
  height: col.y + col.height

  Text {
    id: name
    anchors.left: parent.left
    width: root.width - root.controlWidth - 12
    height: Math.max(28, implicitHeight)
    verticalAlignment: Text.AlignVCenter
    text: root.label
    textFormat: Text.PlainText
    color: Theme.text
    font.family: Theme.font
    font.pixelSize: 12
    font.weight: Font.Medium
    wrapMode: Text.WordWrap
  }

  Item {
    id: slot
    anchors.right: parent.right
    width: root.controlWidth
    height: Math.max(28, childrenRect.height)
  }

  Column {
    id: col
    y: Math.max(name.height, slot.height) + 2
    width: root.width
    spacing: 3

    Text {
      width: parent.width
      visible: root.help.length > 0
      text: root.help
      textFormat: Text.PlainText
      wrapMode: Text.WordWrap
      color: Theme.faint
      font.family: Theme.font
      font.pixelSize: 11
    }
    Text {
      width: parent.width
      visible: root.errorText.length > 0
      text: root.errorText
      textFormat: Text.PlainText
      wrapMode: Text.WordWrap
      color: Theme.error
      font.family: Theme.font
      font.pixelSize: 11
    }
  }
}
