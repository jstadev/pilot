import QtQuick

// The liquid glass of the pill (Orb.qml) as a card: a translucent body, a white gradient from top to bottom, a bright
// rim and a soft shadow built from stacked translucent shapes (the same on any renderer). For a blur behind it, add a
// Hyprland rule for the layer namespace: `layerrule = blur, pilot-widget` (and `pilot-popups`).
Item {
  id: root

  property real radius: 22
  property bool shadow: true
  // 1 for a panel, less for a small capsule inside it.
  property real strength: 1
  readonly property bool dark: Theme.dark
  default property alias content: slot.data

  Repeater {
    model: root.shadow ? 4 : 0
    Rectangle {
      required property int index
      x: -index
      y: 3 - index
      width: root.width + 2 * index
      height: root.height + 2 * index
      radius: root.radius + index
      color: "#000000"
      opacity: 0.11 - index * 0.025
    }
  }

  Rectangle {
    anchors.fill: parent
    radius: root.radius
    color: root.dark ? Qt.rgba(0.06, 0.07, 0.10, 0.80 * root.strength) : Qt.rgba(0.97, 0.97, 0.99, 0.82 * root.strength)
    Behavior on color { ColorAnimation { duration: Theme.motion } }

    Rectangle {
      anchors.fill: parent
      radius: parent.radius
      gradient: Gradient {
        GradientStop { position: 0; color: Qt.rgba(1, 1, 1, root.dark ? 0.16 : 0.45) }
        GradientStop { position: 0.5; color: Qt.rgba(1, 1, 1, root.dark ? 0.04 : 0.10) }
        GradientStop { position: 1; color: Qt.rgba(1, 1, 1, root.dark ? 0.08 : 0.22) }
      }
    }
    Rectangle {
      anchors.fill: parent
      radius: parent.radius
      color: "transparent"
      border.width: 1.5
      border.color: root.dark ? Qt.rgba(1, 1, 1, 0.30) : Qt.rgba(0, 0, 0, 0.14)
    }
  }

  Item {
    id: slot
    anchors.fill: parent
  }
}
