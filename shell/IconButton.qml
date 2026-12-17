import QtQuick
import QtQuick.Shapes

// Small round button with a glyph drawn as a path: "up" or "down" (chevron),
// "gear" or "close".
Rectangle {
  id: root

  property string glyph: "up"
  signal clicked()

  width: 26
  height: 26
  radius: 13
  color: area.pressed ? Theme.pressed : (area.containsMouse ? Theme.hover : "transparent")
  Behavior on color { ColorAnimation { duration: 120 } }

  Shape {
    anchors.centerIn: parent
    visible: root.glyph === "up" || root.glyph === "down"
    width: 10
    height: 6
    rotation: root.glyph === "down" ? 180 : 0
    preferredRendererType: Shape.CurveRenderer
    Behavior on rotation { NumberAnimation { duration: Theme.motion; easing.type: Easing.OutCubic } }
    ShapePath {
      strokeColor: Theme.dim
      strokeWidth: 1.6
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      PathPolyline { path: [Qt.point(0, 6), Qt.point(5, 1), Qt.point(10, 6)] }
    }
  }

  // Gear: 8 teeth around a hub, drawn from computed points.
  Shape {
    anchors.centerIn: parent
    visible: root.glyph === "gear"
    width: 16
    height: 16
    preferredRendererType: Shape.CurveRenderer
    ShapePath {
      strokeColor: Theme.dim
      strokeWidth: 1.4
      fillColor: "transparent"
      joinStyle: ShapePath.RoundJoin
      PathPolyline {
        path: {
          const pts = []
          for (let i = 0; i < 8; i++) {
            const a = i * Math.PI / 4
            for (const [d, r] of [[-0.36, 5.4], [-0.2, 7.4], [0.2, 7.4], [0.36, 5.4]])
              pts.push(Qt.point(8 + r * Math.cos(a + d), 8 + r * Math.sin(a + d)))
          }
          pts.push(pts[0])
          return pts
        }
      }
    }
    ShapePath {
      strokeColor: Theme.dim
      strokeWidth: 1.4
      fillColor: "transparent"
      PathAngleArc { centerX: 8; centerY: 8; radiusX: 2.3; radiusY: 2.3; startAngle: 0; sweepAngle: 360 }
    }
  }

  Shape {
    anchors.centerIn: parent
    visible: root.glyph === "close"
    width: 10
    height: 10
    preferredRendererType: Shape.CurveRenderer
    ShapePath {
      strokeColor: Theme.dim
      strokeWidth: 1.6
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      PathMove { x: 1; y: 1 }
      PathLine { x: 9; y: 9 }
      PathMove { x: 9; y: 1 }
      PathLine { x: 1; y: 9 }
    }
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: root.clicked()
  }
}
