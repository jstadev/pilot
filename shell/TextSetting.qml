import QtQuick

// A text setting with no list of choices (the server address). With
// `secret`, the value is masked and never shown: the daemon sends only
// whether one is saved (true or false); a new one replaces it, Remove deletes
// it. Enter or leaving the field sends `set`; Escape undoes the edit.
Item {
  id: root

  property var value: null
  property bool secret: false
  property string label: ""
  // An API key is longer than a device token; a server address longer than a name.
  property int maxLength: secret ? 100 : 200
  property string savedText: "Saved. Paste a new one to replace it"
  signal picked(string value)

  readonly property bool saved: secret && value === true

  width: parent ? parent.width : 200
  height: 28

  function commit() {
    const v = input.text.trim()
    if (secret) {
      // The typed secret leaves the field at once; only the daemon keeps it.
      input.text = ""
      if (v.length > 0) picked(v)
    } else if (typeof value === "string" && v !== value) {
      picked(v)
    }
  }
  function undo() { input.text = secret || typeof value !== "string" ? "" : value }

  onValueChanged: if (!input.activeFocus) undo()

  Rectangle {
    anchors { left: parent.left; right: remove.visible ? remove.left : parent.right; rightMargin: remove.visible ? 6 : 0 }
    height: 28
    radius: 14
    color: Theme.field
    border.color: input.activeFocus ? Theme.focus : Theme.border
    border.width: input.activeFocus ? 2 : 1

    TextInput {
      id: input
      anchors { left: parent.left; leftMargin: 10; right: parent.right; rightMargin: 10; verticalCenter: parent.verticalCenter }
      clip: true
      activeFocusOnTab: true
      maximumLength: root.maxLength
      echoMode: root.secret ? TextInput.Password : TextInput.Normal
      inputMethodHints: Qt.ImhNoPredictiveText | Qt.ImhNoAutoUppercase | (root.secret ? Qt.ImhSensitiveData | Qt.ImhHiddenText : 0)
      selectByMouse: true
      color: Theme.text
      selectionColor: Theme.focus
      selectedTextColor: "#ffffff"
      font.family: Theme.font
      font.pixelSize: 12
      Accessible.name: root.label
      Component.onCompleted: root.undo()
      onAccepted: root.commit()
      onEditingFinished: if (!activeFocus) root.commit()
      Keys.onEscapePressed: event => {
        // Escape with an edit undoes it; without one it goes on and closes the panel.
        const edited = root.secret ? text.length > 0 : text !== (typeof root.value === "string" ? root.value : "")
        if (edited) root.undo()
        event.accepted = edited
      }

      Text {
        anchors.fill: parent
        verticalAlignment: Text.AlignVCenter
        visible: input.text.length === 0
        text: root.secret ? (root.saved ? root.savedText : "Not set") : ""
        textFormat: Text.PlainText
        color: Theme.faint
        font: input.font
        elide: Text.ElideRight
      }
    }
  }

  PanelButton {
    id: remove
    anchors.right: parent.right
    height: 28
    text: "Remove"
    visible: root.saved
    onClicked: root.picked("")
  }
}
