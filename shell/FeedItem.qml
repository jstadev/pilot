import QtQuick

// One line of the feed: a small kind label and the text.
Item {
  id: root

  property string itemKind: "you"
  property string itemText: ""
  property real itemAt: 0
  property string agentName: "the agent"
  property real textLineHeight: 1.6

  readonly property var labels: ({ you: "You", claude: agentName, action: "Action", error: "Error", typed: "Typed" })

  implicitHeight: body.implicitHeight + label.implicitHeight + 2
  height: implicitHeight

  Text {
    id: label
    anchors.left: parent.left
    text: root.labels[root.itemKind] || ""
    textFormat: Text.PlainText
    color: root.itemKind === "claude" ? Theme.accent : root.itemKind === "error" ? Theme.error : Theme.faint
    font.family: Theme.font
    font.pixelSize: 10
    font.weight: Font.DemiBold
    font.capitalization: Font.AllUppercase
    font.letterSpacing: 0.6
  }

  Text {
    anchors.right: parent.right
    anchors.baseline: label.baseline
    text: root.itemAt > 0 ? Qt.formatTime(new Date(root.itemAt), "HH:mm") : ""
    textFormat: Text.PlainText
    color: Theme.faint
    font.family: Theme.font
    font.pixelSize: 10
  }

  Text {
    id: body
    anchors.top: label.bottom
    anchors.topMargin: 2
    width: parent.width
    text: root.itemText
    textFormat: Text.PlainText
    wrapMode: Text.Wrap
    color: root.itemKind === "error" ? Theme.error : root.itemKind === "action" ? Theme.dim : Theme.text
    font.family: Theme.font
    font.pixelSize: 13
    lineHeight: root.textLineHeight
  }
}
