import QtQuick

// Shortcut field with a recorder. A click starts recording: the field shows
// "Press the keys" and takes the next key press with its modifiers. The combo
// string follows SPEC.md: mods in the order SUPER, CTRL, ALT, SHIFT, then
// " + " and the key name (the daemon sorts the mods). Escape alone cancels.
// Space or Enter on the focused field also starts recording.
Rectangle {
  id: root

  property var value: null
  property bool recording: false
  property string hint: ""
  signal recorded(string combo)
  signal started()

  height: 28
  radius: 8
  color: recording || area.containsMouse ? Theme.hover : Theme.field
  border.color: recording || activeFocus ? Theme.focus : Theme.border
  border.width: recording || activeFocus ? 2 : 1
  activeFocusOnTab: true
  Keys.onPressed: event => {
    if (event.key === Qt.Key_Space || event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
      root.start()
      event.accepted = true
    }
  }
  Behavior on color { ColorAnimation { duration: 150 } }

  readonly property var names: {
    const m = {}
    m[Qt.Key_Space] = "SPACE"; m[Qt.Key_Return] = "RETURN"; m[Qt.Key_Enter] = "RETURN"
    m[Qt.Key_Escape] = "ESCAPE"; m[Qt.Key_Tab] = "TAB"; m[Qt.Key_Backtab] = "TAB"
    m[Qt.Key_Backspace] = "BACKSPACE"; m[Qt.Key_Insert] = "INSERT"; m[Qt.Key_Delete] = "DELETE"
    m[Qt.Key_Home] = "HOME"; m[Qt.Key_End] = "END"; m[Qt.Key_PageUp] = "PAGE_UP"; m[Qt.Key_PageDown] = "PAGE_DOWN"
    m[Qt.Key_Up] = "UP"; m[Qt.Key_Down] = "DOWN"; m[Qt.Key_Left] = "LEFT"; m[Qt.Key_Right] = "RIGHT"
    // Punctuation with its shifted form (US layout), so SHIFT + key still names the key.
    const pairs = [["GRAVE", "`~"], ["MINUS", "-_"], ["EQUAL", "=+"], ["COMMA", ",<"], ["PERIOD", ".>"],
      ["SLASH", "/?"], ["SEMICOLON", ";:"], ["APOSTROPHE", "'\""], ["BACKSLASH", "\\|"],
      ["BRACKETLEFT", "[{"], ["BRACKETRIGHT", "]}"]]
    for (const [name, chars] of pairs)
      for (const c of chars) m[c.charCodeAt(0)] = name
    const shiftedDigits = ")!@#$%^&*("
    for (let d = 0; d < 10; d++) m[shiftedDigits.charCodeAt(d)] = String(d)
    return m
  }

  function keyName(key) {
    if (key >= Qt.Key_A && key <= Qt.Key_Z) return String.fromCharCode(key)
    if (key >= Qt.Key_0 && key <= Qt.Key_9) return String.fromCharCode(key)
    if (key >= Qt.Key_F1 && key <= Qt.Key_F12) return "F" + (key - Qt.Key_F1 + 1)
    return names[key] || ""
  }

  function start() {
    recording = true
    hint = ""
    catcher.forceActiveFocus()
    started()
  }
  function cancel() {
    recording = false
    hint = ""
  }

  // Returns the hint text after the key press ("" when a combo was recorded
  // or the press was a modifier alone).
  function handleKey(key, modifiers) {
    if (!recording) return "not recording"
    const modKeys = [Qt.Key_Shift, Qt.Key_Control, Qt.Key_Meta, Qt.Key_Alt, Qt.Key_Super_L, Qt.Key_Super_R,
      Qt.Key_AltGr, Qt.Key_Hyper_L, Qt.Key_Hyper_R]
    if (modKeys.indexOf(key) >= 0) return ""
    const mods = []
    if (modifiers & Qt.MetaModifier) mods.push("SUPER")
    if (modifiers & Qt.ControlModifier) mods.push("CTRL")
    if (modifiers & Qt.AltModifier) mods.push("ALT")
    if (modifiers & Qt.ShiftModifier) mods.push("SHIFT")
    if (key === Qt.Key_Escape && mods.length === 0) {
      cancel()
      return ""
    }
    if (mods.length === 0) {
      hint = "Use at least one of Super, Ctrl, Alt, Shift"
      return hint
    }
    const name = keyName(key)
    if (name.length === 0) {
      hint = "This key cannot be a shortcut"
      return hint
    }
    recording = false
    hint = ""
    const combo = mods.join(" + ") + " + " + name
    recorded(combo)
    return combo
  }

  Text {
    anchors.left: parent.left
    anchors.leftMargin: 10
    anchors.right: parent.right
    anchors.rightMargin: 10
    anchors.verticalCenter: parent.verticalCenter
    text: root.recording ? "Press the keys" : (root.value !== null ? root.value : "Not set")
    textFormat: Text.PlainText
    color: root.value !== null || root.recording ? Theme.text : Theme.faint
    font.family: Theme.font
    font.pixelSize: 12
    font.weight: Font.Medium
    elide: Text.ElideRight
  }

  Item {
    id: catcher
    focus: root.recording
    Keys.onPressed: event => {
      root.handleKey(event.key, event.modifiers)
      event.accepted = true
    }
    onActiveFocusChanged: if (!activeFocus && root.recording) root.cancel()
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: root.recording ? root.cancel() : root.start()
  }
}
