import QtQuick
import QtQuick.Shapes

// Small round button with a glyph drawn as a path: "up" or "down" (chevron), "gear" or "close", and the glyphs of the
// app window: back, mic, stop, copy, again, info, dots, check (24 px paths, scaled to the button). `tint` colours the
// glyph, `filled` fills a round button with the field colour, and Tab reaches it (Space and Enter press it).
Rectangle {
  id: root

  property string glyph: "up"
  property real size: 26
  property color tint: Theme.dim
  property bool filled: false
  property bool solid: false
  property string label: ""
  signal clicked()

  readonly property var paths: ({
    back: "M15 5L8 12L15 19",
    mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3",
    stop: "M7 7h10v10H7z",
    copy: "M9 9h10v10H9zM5 15V5h10",
    again: "M20 12a8 8 0 1 1-2.5-5.8M20 4v5h-5",
    info: "M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 11v5.5M12 7.5v.5",
    dots: "M5.5 12h1M11.5 12h1M17.5 12h1",
    check: "M5 12.5L9.5 17L19 7.5"
  })
  readonly property string svg: paths[glyph] || ""

  width: size
  height: size
  radius: size / 2
  activeFocusOnTab: true
  Accessible.role: Accessible.Button
  Accessible.name: label
  color: solid ? (area.pressed ? Theme.accentLine : Theme.accent)
    : area.pressed ? Theme.pressed : (area.containsMouse ? Theme.hover : filled ? Theme.field : "transparent")
  border.color: root.activeFocus ? Theme.focus : "transparent"
  border.width: root.activeFocus ? 2 : 0
  Behavior on color { ColorAnimation { duration: 120 } }
  Keys.onPressed: event => {
    if (event.key === Qt.Key_Space || event.key === Qt.Key_Return || event.key === Qt.Key_Enter) { root.clicked(); event.accepted = true }
  }

  Shape {
    anchors.centerIn: parent
    visible: root.svg.length > 0
    width: 24
    height: 24
    scale: Math.min(1, root.size / 34)
    preferredRendererType: Shape.CurveRenderer
    ShapePath {
      strokeColor: root.solid ? Theme.inkOnAccent : root.tint
      strokeWidth: root.glyph === "dots" ? 2.6 : 1.9
      fillColor: root.glyph === "stop" ? (root.solid ? Theme.inkOnAccent : root.tint) : "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      PathSvg { path: root.svg }
    }
  }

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
