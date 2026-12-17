import QtQuick
import QtQuick.Shapes

// The agent cursor: an orange arrow with a white outline and a chip with the
// agent's name. The arrow tip sits at the item origin (0,0).
Item {
  id: root

  property real size: 1
  property bool pressed: false
  property bool typing: false
  property bool showLabel: true
  property string name: "Agent"

  width: 1
  height: 1

  Item {
    id: arrow
    scale: root.size * (root.pressed ? 0.88 : 1)
    transformOrigin: Item.TopLeft
    Behavior on scale { NumberAnimation { duration: 120; easing.type: Easing.OutCubic } }

    // Soft shadow under the arrow.
    Shape {
      x: 1.2
      y: 2
      opacity: 0.35
      preferredRendererType: Shape.CurveRenderer
      ShapePath {
        fillColor: Theme.shadow
        strokeColor: "transparent"
        PathPolyline { path: arrowPoints.path }
      }
    }

    Shape {
      preferredRendererType: Shape.CurveRenderer
      ShapePath {
        fillColor: Theme.accent
        strokeColor: Theme.outline
        strokeWidth: 1.5
        joinStyle: ShapePath.RoundJoin
        PathPolyline { path: arrowPoints.path }
      }
    }
  }

  QtObject {
    id: arrowPoints
    readonly property var path: [
      Qt.point(0, 0), Qt.point(0, 19), Qt.point(5, 14.5), Qt.point(8.4, 22.2),
      Qt.point(11.4, 20.9), Qt.point(8.1, 13.4), Qt.point(14.6, 13.4), Qt.point(0, 0)
    ]
  }

  Rectangle {
    id: chip
    visible: root.showLabel
    x: 15 * root.size
    y: 19 * root.size
    height: 20
    width: chipRow.implicitWidth + 14
    radius: 10
    color: Theme.accent
    border.color: Theme.outline
    border.width: 1

    Row {
      id: chipRow
      anchors.centerIn: parent
      spacing: 5

      // Keyboard glyph while Claude types.
      Item {
        visible: root.typing
        width: 14
        height: 10
        anchors.verticalCenter: parent.verticalCenter
        Rectangle {
          anchors.fill: parent
          radius: 2
          color: "transparent"
          border.color: Theme.inkOnAccent
          border.width: 1.2
        }
        Rectangle { x: 3; y: 3; width: 2; height: 1.5; color: Theme.inkOnAccent }
        Rectangle { x: 6; y: 3; width: 2; height: 1.5; color: Theme.inkOnAccent }
        Rectangle { x: 9; y: 3; width: 2; height: 1.5; color: Theme.inkOnAccent }
        Rectangle { x: 4; y: 6; width: 6; height: 1.5; color: Theme.inkOnAccent }
      }

      Text {
        text: root.typing ? root.name + " is typing" : root.name
        textFormat: Text.PlainText
        color: Theme.inkOnAccent
        font.family: Theme.font
        font.pixelSize: 11
        font.weight: Font.DemiBold
        anchors.verticalCenter: parent.verticalCenter
      }
    }

    SequentialAnimation on opacity {
      running: root.typing
      loops: Animation.Infinite
      onRunningChanged: if (!running) chip.opacity = 1
      NumberAnimation { from: 1; to: 0.8; duration: 450; easing.type: Easing.InOutSine }
      NumberAnimation { from: 0.8; to: 1; duration: 450; easing.type: Easing.InOutSine }
    }
  }
}
