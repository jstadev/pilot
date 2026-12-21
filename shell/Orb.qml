import QtQuick

// The Pilot pill: a round "liquid glass" button with a voice wave inside and no text. The bars show the state:
// idle (low, calm, slate), listening (they follow the mic level, purple, the main colour), working (a wave travels
// across them, blue) and done (they rise once in green). With `glass: false` only the wave draws (28 x 28), for the panel header.
// The glass and the shadow are stacked translucent shapes, not a shader, so it draws the same on any renderer.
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

  readonly property real size: glass ? 40 : 28
  readonly property real lvl: Math.min(1, level * 2.4)
  // Bar colours, top and bottom of each bar.
  readonly property color c1: orbState === "listening" ? "#c084fc" : orbState === "working" ? "#38bdf8"
    : orbState === "done" ? "#86efac" : "#94a3b8"
  readonly property color c2: orbState === "listening" ? "#7c3aed" : orbState === "working" ? "#2563eb"
    : orbState === "done" ? "#22c55e" : "#64748b"

  implicitWidth: size
  implicitHeight: size
  width: implicitWidth
  height: implicitHeight
  Accessible.role: Accessible.Button
  Accessible.name: "Pilot " + tip

  // ------------------------------------------------------------ glass body
  // A solid glass marble, not a see-through ring: a deep base, a bright curved highlight, a gradient rim and a glow of
  // the state colour around it, so it stands out on light and dark windows alike.
  // The outer glow and the drop shadow.
  Repeater {
    model: root.glass ? 4 : 0
    Rectangle {
      required property int index
      x: -2 - index * 2
      y: x + (index < 2 ? 2 : 0)
      width: root.width - 2 * x
      height: width
      radius: width / 2
      color: index < 2 ? "#000000" : root.c2
      opacity: index < 2 ? 0.22 - index * 0.08 : (root.orbState === "idle" ? 0.10 : 0.22) - (index - 2) * 0.08
      Behavior on color { ColorAnimation { duration: 220 } }
    }
  }
  Rectangle {
    visible: root.glass
    anchors.fill: parent
    radius: width / 2
    // The deep base: nearly opaque, a little purple.
    gradient: Gradient {
      GradientStop { position: 0; color: "#f22a2340" }
      GradientStop { position: 1; color: "#f5100c1c" }
    }
    // The state colour glows up from inside the bottom.
    Rectangle {
      width: parent.width * 0.86
      height: width * 0.62
      radius: height / 2
      anchors.horizontalCenter: parent.horizontalCenter
      y: parent.height * 0.42
      color: root.c2
      opacity: root.orbState === "idle" ? 0.18 : 0.32 + 0.25 * root.lvl
      Behavior on color { ColorAnimation { duration: 220 } }
      Behavior on opacity { NumberAnimation { duration: 120 } }
    }
    // The curved glass highlight on the top half.
    Rectangle {
      x: parent.width * 0.16
      y: parent.height * 0.06
      width: parent.width * 0.68
      height: parent.height * 0.36
      radius: height / 2
      gradient: Gradient {
        GradientStop { position: 0; color: Qt.rgba(1, 1, 1, 0.42) }
        GradientStop { position: 1; color: Qt.rgba(1, 1, 1, 0.02) }
      }
    }
    // The rim: bright on top, darker at the bottom (two rings).
    Rectangle {
      anchors.fill: parent
      radius: parent.radius
      color: "transparent"
      border.width: 1.5
      border.color: Qt.rgba(1, 1, 1, 0.55)
    }
    Rectangle {
      anchors.fill: parent
      anchors.margins: 1.5
      radius: width / 2
      color: "transparent"
      border.width: 1
      border.color: Qt.rgba(0, 0, 0, 0.35)
    }
  }

  // ----------------------------------------------------------------- wave
  // Nine bars under a round envelope, like a voice print in a circle.
  readonly property var envelope: [0.34, 0.52, 0.72, 0.88, 1.0, 0.88, 0.72, 0.52, 0.34]
  property real phase: 0
  NumberAnimation on phase {
    running: root.visible && root.orbState !== "idle"
    from: 0
    to: Math.PI * 2
    duration: root.orbState === "working" ? 1100 : 1600
    loops: Animation.Infinite
  }
  // Done: the bars rise once.
  property real pop: 0
  SequentialAnimation on pop {
    id: popAnim
    running: false
    NumberAnimation { to: 1; duration: 160; easing.type: Easing.OutCubic }
    NumberAnimation { to: 0; duration: 420; easing.type: Easing.InOutSine }
  }
  onOrbStateChanged: if (orbState === "done") popAnim.restart()

  Row {
    id: wave
    anchors.centerIn: parent
    spacing: root.size * 0.04
    opacity: root.connected ? 1 : 0.5
    Repeater {
      model: root.envelope.length
      Rectangle {
        required property int index
        readonly property real env: root.envelope[index]
        readonly property real maxH: root.size * 0.64
        // Each state moves the bars its own way; the floor keeps a thin line visible.
        readonly property real amount: root.orbState === "listening"
            ? 0.4 + 0.6 * root.lvl * (0.7 + 0.3 * Math.sin(root.phase * 3 + index * 1.3))
          : root.orbState === "working"
            ? 0.45 + 0.5 * (0.5 + 0.5 * Math.sin(root.phase - index * 0.8))
          : root.orbState === "done" ? 0.6 + 0.4 * root.pop
          : 0.55
        width: root.size * 0.055
        height: Math.max(width, maxH * env * amount)
        radius: width / 2
        anchors.verticalCenter: parent.verticalCenter
        gradient: Gradient {
          GradientStop { position: 0; color: root.c1 }
          GradientStop { position: 1; color: root.c2 }
        }
        Behavior on height { NumberAnimation { duration: root.orbState === "listening" ? 70 : 160; easing.type: Easing.OutCubic } }
      }
    }
  }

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
