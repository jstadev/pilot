import QtQuick

// One voice of the catalog: its name and facts, and the buttons of the
// commands that the daemon offers (`commands` of the `settings` event).
// A command the daemon does not offer has no button. Tab reaches each
// button; Space or Enter presses it.
Item {
  id: root

  required property var voice
  property var commands: []
  // Text of a running download or action ("" when none).
  property string busy: ""
  signal command(string name)

  readonly property bool canDownload: commands.indexOf("ensureModel") >= 0
  readonly property bool canRemove: commands.indexOf("removeModel") >= 0
  readonly property bool canSample: commands.indexOf("sampleVoice") >= 0

  width: parent ? parent.width : 0
  height: Math.max(32, info.height)

  Column {
    id: info
    anchors { left: parent.left; right: acts.left; rightMargin: 10; verticalCenter: parent.verticalCenter }
    spacing: 1
    Text {
      width: parent.width
      text: root.voice.name
      textFormat: Text.PlainText
      color: Theme.text
      font.family: Theme.font
      font.pixelSize: 12
      font.weight: Font.Medium
      elide: Text.ElideRight
    }
    Text {
      width: parent.width
      text: root.voice.meta
      textFormat: Text.PlainText
      color: Theme.faint
      font.family: Theme.font
      font.pixelSize: 11
      elide: Text.ElideRight
    }
  }

  Row {
    id: acts
    anchors { right: parent.right; verticalCenter: parent.verticalCenter }
    spacing: 6

    Text {
      height: 28
      verticalAlignment: Text.AlignVCenter
      visible: root.busy.length > 0 || (root.voice.installed ? !root.canSample && (!root.canRemove || root.voice.cloud) : !root.canDownload || root.voice.cloud)
      text: root.busy.length > 0 ? root.busy : root.voice.installed ? "Installed" : "Not downloaded"
      textFormat: Text.PlainText
      color: Theme.dim
      font.family: Theme.font
      font.pixelSize: 11
    }
    PanelButton {
      height: 28
      text: "Play sample"
      visible: root.busy.length === 0 && root.voice.installed && root.canSample
      activeFocusOnTab: visible
      border.color: activeFocus ? Theme.focus : Theme.border
      border.width: activeFocus ? 2 : 1
      Accessible.role: Accessible.Button
      Accessible.name: text + " " + root.voice.name
      Keys.onSpacePressed: root.command("sampleVoice")
      Keys.onReturnPressed: root.command("sampleVoice")
      onClicked: root.command("sampleVoice")
    }
    PanelButton {
      height: 28
      text: "Remove"
      visible: root.busy.length === 0 && root.voice.installed && root.canRemove && !root.voice.cloud
      activeFocusOnTab: visible
      border.color: activeFocus ? Theme.focus : Theme.border
      border.width: activeFocus ? 2 : 1
      Accessible.role: Accessible.Button
      Accessible.name: text + " " + root.voice.name
      Keys.onSpacePressed: root.command("removeModel")
      Keys.onReturnPressed: root.command("removeModel")
      onClicked: root.command("removeModel")
    }
    PanelButton {
      height: 28
      text: "Download"
      visible: root.busy.length === 0 && !root.voice.installed && root.canDownload && !root.voice.cloud
      activeFocusOnTab: visible
      border.color: activeFocus ? Theme.focus : Theme.border
      border.width: activeFocus ? 2 : 1
      Accessible.role: Accessible.Button
      Accessible.name: text + " " + root.voice.name
      Keys.onSpacePressed: root.command("ensureModel")
      Keys.onReturnPressed: root.command("ensureModel")
      onClicked: root.command("ensureModel")
    }
  }
}
