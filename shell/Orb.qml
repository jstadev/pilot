import QtQuick
import QtQuick.Shapes

// The Pilot pill: a 52 x 28 "liquid glass" capsule with an orb in the centre and no text. The core colour shows the
// state: idle, listening (a ring breathes with the mic level), working (an arc turns) and done. With `glass: false`
// only the orb draws (28 x 28), for the panel header. The glow and the shadow are stacked translucent shapes, not a
// shader, so the pill draws the same on any renderer.
Item {
  id: root

  // "idle", "listening", "working" or "done".
  property string orbState: "idle"
  property bool connected: true
  property real level: 0
  property bool glass: true
  property bool hovered: false
  // The tooltip text; empty shows none.
  property string tip: ""

  readonly property color tint: orbState === "listening" ? "#ff5a5f"
    : orbState === "working" ? "#ffd166"
    : orbState === "done" ? "#4ade80" : "#8b93a7"
  readonly property real lvl: Math.min(1, level * 2.2)

  implicitWidth: glass ? 52 : 28
  implicitHeight: 28
  width: implicitWidth
  height: implicitHeight
  Accessible.role: Accessible.Button
  Accessible.name: "Pilot " + tip

  // ------------------------------------------------------------ glass body
  // Soft drop shadow: three rounded rectangles, each a little larger and fainter.
  Repeater {
    model: root.glass ? 3 : 0
    Rectangle {
      required property int index
      x: -index
      y: 3 - index
      width: root.width + 2 * index
      height: root.height + 2 * index
      radius: height / 2
      color: "#000000"
      opacity: 0.1 - index * 0.025
    }
  }

  Rectangle {
    id: body
    visible: root.glass
    anchors.fill: parent
    radius: height / 2
    color: "#5910131c"
    // The white top-to-bottom gradient of the glass: 0.28, 0.08, 0.14.
    Rectangle {
      anchors.fill: parent
      radius: parent.radius
      gradient: Gradient {
        GradientStop { position: 0; color: Qt.rgba(1, 1, 1, 0.28) }
        GradientStop { position: 0.5; color: Qt.rgba(1, 1, 1, 0.08) }
        GradientStop { position: 1; color: Qt.rgba(1, 1, 1, 0.14) }
      }
    }
    // The bright rim: 2 px at 35% white.
    Rectangle {
      anchors.fill: parent
      radius: parent.radius
      color: "transparent"
      border.width: 2
      border.color: Qt.rgba(1, 1, 1, 0.35)
    }
  }

  // ----------------------------------------------------------------- orb
  Item {
    id: orb
    width: 28
    height: 28
    anchors.centerIn: parent
    opacity: root.connected ? 1 : 0.55

    // The glow under the orb: an ellipse of the state colour at 22% in all, built from four layers.
    Repeater {
      model: 4
      Rectangle {
        required property int index
        width: 36 - index * 6
        height: 14 - index * 2.5
        radius: height / 2
        x: (orb.width - width) / 2
        y: 19 - height / 2
        color: root.tint
        opacity: 0.055
        Behavior on color { ColorAnimation { duration: 180 } }
      }
    }
    // The halo of the core.
    Repeater {
      model: 3
      Rectangle {
        required property int index
        width: 12 + (index + 1) * 4
        height: width
        radius: width / 2
        x: (orb.width - width) / 2
        y: (orb.height - height) / 2
        color: root.tint
        opacity: 0.12
        Behavior on color { ColorAnimation { duration: 180 } }
      }
    }

    // Listening: a ring at r 11 that breathes with the mic level.
    Rectangle {
      id: ring
      width: 22
      height: 22
      radius: 11
      anchors.centerIn: parent
      color: "transparent"
      border.width: 1.6
      border.color: root.tint
      property real breath: 0
      opacity: root.orbState === "listening" ? 0.45 + 0.4 * root.lvl : 0
      scale: 1 + 0.04 * breath + 0.18 * root.lvl
      visible: opacity > 0.01
      Behavior on opacity { NumberAnimation { duration: 180 } }
      Behavior on scale { NumberAnimation { duration: 90 } }
      SequentialAnimation on breath {
        running: root.orbState === "listening"
        loops: Animation.Infinite
        NumberAnimation { to: 1; duration: 800; easing.type: Easing.InOutSine }
        NumberAnimation { to: 0; duration: 800; easing.type: Easing.InOutSine }
      }
    }

    // Working: a 90 degree arc turns around the core.
    Item {
      id: spinner
      anchors.fill: parent
      opacity: root.orbState === "working" ? 1 : 0
      visible: opacity > 0.01
      Behavior on opacity { NumberAnimation { duration: 180 } }
      NumberAnimation on rotation {
        running: spinner.visible
        from: 0
        to: 360
        duration: 900
        loops: Animation.Infinite
      }
      Shape {
        anchors.fill: parent
        preferredRendererType: Shape.CurveRenderer
        ShapePath {
          strokeColor: root.tint
          strokeWidth: 2.2
          fillColor: "transparent"
          capStyle: ShapePath.RoundCap
          PathAngleArc {
            centerX: 14
            centerY: 14
            radiusX: 10
            radiusY: 10
            startAngle: -90
            sweepAngle: 90
          }
        }
      }
    }

    // The core: 12 px in the state colour, with a small white highlight.
    Rectangle {
      id: core
      width: 12
      height: 12
      radius: 6
      anchors.centerIn: parent
      color: root.tint
      Behavior on color { ColorAnimation { duration: 180 } }
      // Done: the core swells once.
      SequentialAnimation on scale {
        id: pop
        running: false
        NumberAnimation { to: 1.25; duration: 120; easing.type: Easing.OutCubic }
        NumberAnimation { to: 1; duration: 220; easing.type: Easing.InOutSine }
      }
      Rectangle {
        x: 2.2
        y: 1.6
        width: 4.2
        height: 4.2
        radius: 2.1
        color: "#ffffff"
        opacity: 0.6
      }
    }
  }
  onOrbStateChanged: if (orbState === "done") pop.restart()

  // ------------------------------------------------------------- tooltip
  // It sits above the pill and shows after the pointer rests on it.
  Timer {
    id: tipDelay
    interval: 450
    running: root.hovered && root.tip.length > 0
  }
  Rectangle {
    id: tipBox
    readonly property bool shown: root.hovered && !tipDelay.running && root.tip.length > 0
    opacity: shown ? 1 : 0
    visible: opacity > 0.01
    Behavior on opacity { NumberAnimation { duration: 120 } }
    anchors.horizontalCenter: parent.horizontalCenter
    anchors.bottom: parent.top
    anchors.bottomMargin: 8
    width: tipText.implicitWidth + 20
    height: tipText.implicitHeight + 10
    radius: 8
    color: "#e6101218"
    border.width: 1
    border.color: Qt.rgba(1, 1, 1, 0.18)
    Text {
      id: tipText
      anchors.centerIn: parent
      text: root.tip
      textFormat: Text.PlainText
      color: "#ececef"
      font.family: Theme.font
      font.pixelSize: 12
    }
  }
}
