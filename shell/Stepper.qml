import QtQuick

// - value + over a number range { min, max, step } from the daemon. A click,
// or Left, Right, - or + while it has the focus, only reports the next or
// previous value; the shown value changes with the next `settings` event.
Item {
  id: root

  property var range: null
  property var value: null
  property string suffix: ""
  property string label: ""
  signal picked(var value)

  readonly property bool known: range !== null && typeof value === "number"
  readonly property int decimals: range !== null && range.step < 1 ? 1 : 0
  // Counted in steps, so 1.2 + 0.1 gives 1.3 and not 1.3000000000000003.
  function at(n) { return Number((Math.round(value / range.step + n) * range.step).toFixed(decimals)) }
  function can(n) { return known && (n < 0 ? at(n) >= range.min - 1e-9 : at(n) <= range.max + 1e-9) }
  function by(n) { if (can(n)) picked(at(n)) }

  width: row.width
  height: 28
  activeFocusOnTab: true
  Accessible.role: Accessible.SpinBox
  Accessible.name: label

  Keys.onPressed: event => {
    const k = event.key
    if (k === Qt.Key_Left || k === Qt.Key_Down || k === Qt.Key_Minus) root.by(-1)
    else if (k === Qt.Key_Right || k === Qt.Key_Up || k === Qt.Key_Plus || k === Qt.Key_Equal) root.by(1)
    else return
    event.accepted = true
  }

  Rectangle {
    anchors.fill: row
    anchors.margins: -3
    radius: 10
    color: "transparent"
    border.color: Theme.focus
    border.width: 2
    visible: root.activeFocus
  }

  Row {
    id: row
    spacing: 6

    PanelButton {
      height: 28
      text: "-"
      enabled: root.can(-1)
      onClicked: { root.forceActiveFocus(); root.by(-1) }
    }
    Text {
      width: 44
      height: 28
      horizontalAlignment: Text.AlignHCenter
      verticalAlignment: Text.AlignVCenter
      text: root.known ? root.value.toFixed(root.decimals) + root.suffix : ""
      textFormat: Text.PlainText
      color: Theme.text
      font.family: Theme.font
      font.pixelSize: 12
      font.weight: Font.Medium
    }
    PanelButton {
      height: 28
      text: "+"
      enabled: root.can(1)
      onClicked: { root.forceActiveFocus(); root.by(1) }
    }
  }
}
