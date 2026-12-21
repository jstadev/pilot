import QtQuick
import QtQuick.Shapes

// A dropdown in Pilot's theme (no native popup). The list opens inline under
// the button, so it is never clipped by the scrolling panel. `options` is a
// list of {value, label}; `value` is the current value from the daemon (null
// while unknown). A pick only reports the choice; the shown value changes
// with the next `settings` event. An option with a `group` label starts a
// heading when the group changes (the provider picker). Keys: Enter, Space, Up or Down open it; Up,
// Down, Home and End move; Enter or Space picks; Escape or Tab closes.
Item {
  id: root

  property var options: []
  property var value: null
  property string label: ""
  property bool open: false
  property int at: 0
  signal picked(var value)
  signal opened()

  readonly property int rowH: 26
  readonly property int current: {
    for (let i = 0; i < options.length; i++) if (options[i].value === value) return i
    return -1
  }

  activeFocusOnTab: true
  implicitHeight: 28 + (open ? list.height + 4 : 0)
  Accessible.role: Accessible.ComboBox
  Accessible.name: label

  function show() {
    if (options.length === 0) return
    at = Math.max(0, current)
    open = true
    forceActiveFocus()
    view.positionViewAtIndex(at, ListView.Contain)
    opened()
  }
  function pick(i) {
    open = false
    if (i >= 0 && i < options.length && options[i].value !== value) picked(options[i].value)
  }
  function move(i) {
    at = Math.max(0, Math.min(options.length - 1, i))
    view.positionViewAtIndex(at, ListView.Contain)
  }

  onActiveFocusChanged: if (!activeFocus) open = false
  onOptionsChanged: if (options.length === 0) open = false

  Keys.onPressed: event => {
    const k = event.key
    if (!root.open) {
      if (k === Qt.Key_Down || k === Qt.Key_Up || k === Qt.Key_Return || k === Qt.Key_Enter || k === Qt.Key_Space) {
        root.show()
        event.accepted = true
      }
      return
    }
    if (k === Qt.Key_Down || k === Qt.Key_Up) root.move(root.at + (k === Qt.Key_Down ? 1 : -1))
    else if (k === Qt.Key_Home || k === Qt.Key_End) root.move(k === Qt.Key_Home ? 0 : root.options.length - 1)
    else if (k === Qt.Key_Return || k === Qt.Key_Enter || k === Qt.Key_Space) root.pick(root.at)
    else if (k === Qt.Key_Escape) root.open = false
    else return
    event.accepted = true
  }
  Keys.onTabPressed: event => { root.open = false; event.accepted = false }

  Rectangle {
    id: button
    width: parent.width
    height: 28
    radius: 14
    color: area.pressed ? Theme.pressed : (area.containsMouse ? Theme.hover : Theme.field)
    border.color: root.activeFocus ? Theme.focus : Theme.border
    border.width: root.activeFocus ? 2 : 1
    Behavior on color { ColorAnimation { duration: 120 } }

    Text {
      anchors { left: parent.left; leftMargin: 10; right: caret.left; rightMargin: 6; verticalCenter: parent.verticalCenter }
      text: root.current >= 0 ? root.options[root.current].label : (root.value === null ? "Not set" : String(root.value))
      textFormat: Text.PlainText
      color: root.value === null ? Theme.faint : Theme.text
      font.family: Theme.font
      font.pixelSize: 12
      font.weight: Font.Medium
      elide: Text.ElideRight
    }

    Shape {
      id: caret
      anchors { right: parent.right; rightMargin: 10; verticalCenter: parent.verticalCenter }
      width: 9
      height: 5
      rotation: root.open ? 180 : 0
      preferredRendererType: Shape.CurveRenderer
      ShapePath {
        strokeColor: Theme.dim
        strokeWidth: 1.5
        fillColor: "transparent"
        capStyle: ShapePath.RoundCap
        joinStyle: ShapePath.RoundJoin
        PathPolyline { path: [Qt.point(0.5, 0.5), Qt.point(4.5, 4.5), Qt.point(8.5, 0.5)] }
      }
    }

    MouseArea {
      id: area
      anchors.fill: parent
      hoverEnabled: true
      cursorShape: Qt.PointingHandCursor
      onClicked: root.open ? (root.open = false) : root.show()
    }
  }

  Rectangle {
    id: list
    y: 32
    width: parent.width
    height: Math.min(view.contentHeight, 7 * root.rowH) + 6
    visible: root.open
    radius: 14
    color: Theme.solid
    border.color: Theme.border
    border.width: 1

    ListView {
      id: view
      anchors.fill: parent
      anchors.margins: 3
      clip: true
      boundsBehavior: Flickable.StopAtBounds
      model: root.open ? root.options : []
      delegate: Item {
        id: entry
        required property var modelData
        required property int index
        readonly property bool head: typeof modelData.group === "string" && modelData.group.length > 0
          && (index === 0 || root.options[index - 1].group !== modelData.group)
        width: ListView.view.width
        height: root.rowH + (head ? 20 : 0)

        Text {
          visible: entry.head
          x: 8
          height: 20
          verticalAlignment: Text.AlignBottom
          text: entry.head ? entry.modelData.group : ""
          textFormat: Text.PlainText
          color: Theme.faint
          font.family: Theme.font
          font.pixelSize: 10
          font.weight: Font.DemiBold
          font.capitalization: Font.AllUppercase
        }

        Rectangle {
          readonly property var modelData: entry.modelData
          readonly property int index: entry.index
          y: entry.head ? 20 : 0
          width: parent.width
          height: root.rowH
          radius: 10
          color: index === root.at ? Theme.hover : "transparent"
          // The chosen value has a neutral ring; the row under the keys or the pointer has the hover fill.
          border.color: index === root.current ? Theme.focus : "transparent"
          border.width: 1

          Text {
            anchors { left: parent.left; leftMargin: 8; right: parent.right; rightMargin: 8; verticalCenter: parent.verticalCenter }
            text: modelData.label
            textFormat: Text.PlainText
            color: Theme.text
            font.family: Theme.font
            font.pixelSize: 12
            elide: Text.ElideRight
          }

          MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onEntered: root.at = index
            onClicked: root.pick(index)
          }
        }
      }
    }
  }
}
