import QtQuick
import "Strings.js" as Strings

// An answer that appears word by word: 28 ms per word and at most 1.2 s in all (Strings.typingMs), with a soft caret at
// the end while it types. The box has the height of the whole text from the start, so nothing jumps. With `effect`
// false (the typingEffect setting, or less motion on the system) the whole text shows at once. `finished` comes when
// the last word shows, at once when there is no effect.
Item {
  id: root

  property string full: ""
  property bool effect: true
  property color color: Theme.text
  property real pixelSize: 13
  property real lineHeight: 1.5
  property int maximumLineCount: 0
  readonly property var parts: Strings.words(full)
  readonly property bool typing: progress < parts.length
  // The words shown so far (a real number while the animation runs; the first word shows at once).
  property real progress: 0
  readonly property string shown: parts.slice(0, Math.ceil(progress)).join("")
  signal finished()

  implicitWidth: sizer.implicitWidth
  implicitHeight: sizer.implicitHeight

  function restart() {
    anim.stop()
    // The count comes from the text itself: `parts` may not have its new value yet when onFullChanged runs.
    const n = Strings.words(full).length
    if (!effect || n === 0) {
      progress = n
      finished()
      return
    }
    progress = 0
    anim.to = n
    anim.duration = Strings.typingMs(n)
    anim.start()
  }
  onFullChanged: restart()
  Component.onCompleted: restart()

  NumberAnimation {
    id: anim
    target: root
    property: "progress"
    from: 0
    easing.type: Easing.Linear
    onFinished: root.finished()
  }

  // The size of the whole text.
  Text {
    id: sizer
    width: parent.width
    visible: false
    text: root.full
    textFormat: Text.PlainText
    wrapMode: Text.Wrap
    font.family: Theme.font
    font.pixelSize: root.pixelSize
    lineHeight: root.lineHeight
    maximumLineCount: root.maximumLineCount > 0 ? root.maximumLineCount : 2147483647
    elide: root.maximumLineCount > 0 ? Text.ElideRight : Text.ElideNone
  }

  Text {
    id: label
    width: parent.width
    height: parent.height
    // A thin bar glyph after the last shown word is the caret (it blinks while the text types).
    text: root.shown + (root.typing && root.caretOn ? "\u258F" : "")
    textFormat: Text.PlainText
    wrapMode: Text.Wrap
    color: root.color
    font.family: Theme.font
    font.pixelSize: root.pixelSize
    lineHeight: root.lineHeight
    maximumLineCount: root.maximumLineCount > 0 ? root.maximumLineCount : 2147483647
    elide: root.maximumLineCount > 0 ? Text.ElideRight : Text.ElideNone
  }

  // The soft caret blinks between two strengths while it types.
  property bool caretOn: true
  Timer {
    interval: 380
    repeat: true
    running: root.typing
    onTriggered: root.caretOn = !root.caretOn
  }
}
