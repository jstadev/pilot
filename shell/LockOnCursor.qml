import QtQuick

// The agent cursor "Lock-on": no arrow. Four corner brackets frame the target and snap onto it, so the user sees what the
// agent is about to act on before it acts. The target point sits at the item origin (0,0).
// - move: the brackets travel as a tight frame and open slightly while they glide.
// - target box known (frameW/frameH > 0): the brackets snap around the element with a small overshoot.
// - click: the brackets punch in and flash; drag: they stay pressed in; type: a caret blinks in the chip.
// Amber brackets with a dark under-stroke stay visible on light and dark windows.
Item {
  id: root

  property real size: 1
  property bool pressed: false
  property bool typing: false
  property bool moving: false
  property bool showLabel: true
  property string name: "Agent"
  property string role: ""
  // The element box around the point, in pixels; 0 = unknown, the brackets then form a small square on the point.
  property real frameW: 0
  property real frameH: 0
  property real frameX: 0 // the box centre relative to the point
  property real frameY: 0

  readonly property color amber: "#ffd166"
  readonly property color under: "#1a1400"
  readonly property real pad: 7
  readonly property real idle: 30 * size
  readonly property real arm: Math.max(9, Math.min(16, Math.min(fw, fh) * 0.28))
  readonly property real thick: 3.5 * size

  // The frame now drawn; animated, so every change of target glides and snaps.
  property real fw: (frameW > 0 ? frameW + pad * 2 : idle) * (moving ? 1.18 : 1) * (pressed ? 0.86 : 1) * punch
  property real fh: (frameH > 0 ? frameH + pad * 2 : idle) * (moving ? 1.18 : 1) * (pressed ? 0.86 : 1) * punch
  property real fx: frameW > 0 ? frameX : 0
  property real fy: frameH > 0 ? frameY : 0
  property real punch: 1
  property real flash: 0

  Behavior on fw { NumberAnimation { duration: 260; easing.type: Easing.OutBack; easing.overshoot: 1.6 } }
  Behavior on fh { NumberAnimation { duration: 260; easing.type: Easing.OutBack; easing.overshoot: 1.6 } }
  Behavior on fx { NumberAnimation { duration: 220; easing.type: Easing.OutCubic } }
  Behavior on fy { NumberAnimation { duration: 220; easing.type: Easing.OutCubic } }

  width: 1
  height: 1

  function click(delay) {
    clickAnim.stop()
    clickWait.duration = delay
    clickAnim.start()
  }

  SequentialAnimation {
    id: clickAnim
    PauseAnimation { id: clickWait; duration: 0 }
    ParallelAnimation {
      NumberAnimation { target: root; property: "punch"; to: 0.8; duration: 90; easing.type: Easing.OutCubic }
      NumberAnimation { target: root; property: "flash"; to: 1; duration: 90 }
    }
    ParallelAnimation {
      NumberAnimation { target: root; property: "punch"; to: 1; duration: 320; easing.type: Easing.OutBack; easing.overshoot: 2.2 }
      NumberAnimation { target: root; property: "flash"; to: 0; duration: 420; easing.type: Easing.InCubic }
    }
  }

  // The flash fill inside the frame on a click.
  Rectangle {
    x: root.fx - root.fw / 2
    y: root.fy - root.fh / 2
    width: root.fw
    height: root.fh
    radius: 6
    color: root.amber
    opacity: root.flash * 0.28
  }

  // One corner: two bars, an under-stroke copy first. sx/sy = which corner (-1 left/top, 1 right/bottom).
  component Corner: Item {
    id: c
    required property real sx
    required property real sy
    x: root.fx + c.sx * root.fw / 2
    y: root.fy + c.sy * root.fh / 2
    Repeater {
      model: [{ col: root.under, grow: 1.6, op: 0.55 }, { col: root.amber, grow: 0, op: 1 }]
      Item {
        required property var modelData
        // Horizontal arm, from the corner inwards.
        Rectangle {
          color: modelData.col
          opacity: modelData.op
          radius: height / 2
          width: root.arm + modelData.grow * 2
          height: root.thick + modelData.grow * 2
          x: (c.sx < 0 ? 0 : -width) + (c.sx < 0 ? -modelData.grow : modelData.grow) - (c.sx < 0 ? root.thick / 2 : -root.thick / 2)
          y: -height / 2
        }
        // Vertical arm.
        Rectangle {
          color: modelData.col
          opacity: modelData.op
          radius: width / 2
          width: root.thick + modelData.grow * 2
          height: root.arm + modelData.grow * 2
          x: -width / 2
          y: (c.sy < 0 ? 0 : -height) + (c.sy < 0 ? -modelData.grow : modelData.grow) - (c.sy < 0 ? root.thick / 2 : -root.thick / 2)
        }
      }
    }
  }

  Corner { sx: -1; sy: -1 }
  Corner { sx: 1; sy: -1 }
  Corner { sx: 1; sy: 1 }
  Corner { sx: -1; sy: 1 }

  // The exact target point.
  Rectangle {
    width: 6 * root.size
    height: width
    radius: width / 2
    x: -width / 2
    y: -height / 2
    color: root.amber
    border.color: root.under
    border.width: 1
  }

  // The chip under the frame: the element role while locked on, else the agent name; a caret blinks while typing.
  Rectangle {
    id: chip
    // Only the element role, or a caret while typing: never the agent or provider name.
    visible: root.showLabel && (root.typing || root.role !== "")
    x: root.fx - root.fw / 2
    y: root.fy + root.fh / 2 + 6
    height: 20
    width: chipRow.implicitWidth + 14
    radius: 6
    color: root.amber
    border.color: root.under
    border.width: 1

    Row {
      id: chipRow
      anchors.centerIn: parent
      spacing: 4
      Text {
        text: root.typing ? "" : root.role.toUpperCase()
        textFormat: Text.PlainText
        color: root.under
        font.family: Theme.font
        font.pixelSize: 11
        font.weight: Font.Bold
        font.letterSpacing: 0.6
        anchors.verticalCenter: parent.verticalCenter
      }
      Rectangle {
        visible: root.typing
        width: 2
        height: 12
        color: root.under
        anchors.verticalCenter: parent.verticalCenter
        SequentialAnimation on opacity {
          running: root.typing
          loops: Animation.Infinite
          NumberAnimation { from: 1; to: 0; duration: 420 }
          NumberAnimation { from: 0; to: 1; duration: 420 }
        }
      }
    }
  }
}
