import QtQuick
import Quickshell
import Quickshell.Wayland
import Quickshell.Io
import "ConfirmEvent.js" as ConfirmEvent

// The confirmation pill (SPEC.md "Confirmations"): a high-risk action of the
// agent waits here for Allow or Deny. It has its own control connection, so it
// works whatever the widget shows. Allow needs a mouse click once the pill has
// shown for 0.5 s, or Alt+A: Return and Space never allow. Escape denies, and
// Escape twice within 1 s stops the agent and the mic (the keys reach the pill
// once it has focus: a click on it). The question and the labels show in the
// UI language of the settings event (uiLanguage, "auto": the OS language), from
// the app's language files; an unknown key shows the English text.
PanelWindow {
  id: win

  required property string runtime
  property var question: null
  property bool armed: false
  property real lastEsc: -1e9
  readonly property var riskNames: ({ send: "Send", delete: "Delete", pay: "Payment", secret: "Password",
                                      publish: "Publish", install: "Install", command: "Command", close: "Close" })
  property string lang: "en"
  property var own: ({})
  property var english: ({})
  readonly property string i18n: Quickshell.shellDir + "/../app/ui/i18n/"
  function say(key, fallback) { return ConfirmEvent.label(own, english, key, fallback) }
  function questionText() {
    if (!question) return ""
    const local = ConfirmEvent.question(question, lang, own, english, false)
    return local === null ? question.text : local
  }

  visible: question !== null
  anchors.top: true
  margins.top: 10
  implicitWidth: 460
  implicitHeight: card.height + 4
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: Theme.ns + "-confirm"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.OnDemand

  function send(obj) {
    if (!sock.connected) return
    sock.write(JSON.stringify(obj) + "\n")
    sock.flush()
  }
  function answer(allow) {
    if (!question) return
    send({ cmd: "confirm", id: question.id, allow: allow })
    question = null
  }
  // Every field is checked: an event that does not fit is dropped.
  function handle(line) {
    let ev
    try { ev = JSON.parse(line) } catch (e) { return }
    if (!ev || typeof ev !== "object") return
    const q = ConfirmEvent.parse(ev)
    if (q) {
      question = q
      armed = false
      arm.restart()
    } else if (ev.ev === "settings" && ev.values && typeof ev.values === "object") {
      lang = ConfirmEvent.pick(ev.values.uiLanguage, Qt.locale().uiLanguages)
    } else if (ev.ev === "confirmed" && question && ev.id === question.id) {
      question = null
    }
  }

  Timer { id: arm; interval: 500; onTriggered: win.armed = true }

  // The language files: English (the fallback) and the UI language. A file that cannot be read gives no strings.
  FileView {
    path: win.i18n + "en.json"
    onLoaded: win.english = ConfirmEvent.strings(text())
    onLoadFailed: win.english = ({})
  }
  FileView {
    path: win.i18n + win.lang + ".json"
    onLoaded: win.own = ConfirmEvent.strings(text())
    onLoadFailed: win.own = ({})
  }

  Socket {
    id: sock
    path: win.runtime + "/ctl.sock"
    parser: SplitParser { onRead: data => win.handle(data) }
    onConnectionStateChanged: {
      if (connected) win.send({ cmd: "subscribe" })
      else win.question = null
    }
  }
  // Reconnect every 2 s while the daemon is down.
  Timer {
    interval: 2000
    repeat: true
    triggeredOnStart: true
    running: !sock.connected
    onTriggered: sock.connected = true
  }

  Rectangle {
    id: card
    width: parent.width
    height: body.implicitHeight + 24
    radius: Theme.radius
    color: Theme.solid
    border.color: Theme.accent
    border.width: 1
    focus: true

    Keys.onPressed: (e) => {
      if (e.key === Qt.Key_Escape && !e.isAutoRepeat) {
        const now = Date.now()
        if (now - win.lastEsc <= 1000) { win.lastEsc = -1e9; win.send({ cmd: "stop" }) }
        else win.lastEsc = now
        win.answer(false)
        e.accepted = true
      } else if (e.key === Qt.Key_A && (e.modifiers & Qt.AltModifier) && win.armed) {
        win.answer(true)
        e.accepted = true
      }
    }

    Column {
      id: body
      x: 14
      y: 12
      width: parent.width - 28
      spacing: 10

      Text {
        text: win.question ? win.say("confirm.risk." + win.question.risk, win.riskNames[win.question.risk]).toUpperCase() : ""
        textFormat: Text.PlainText
        color: Theme.accent
        font.family: Theme.font
        font.pixelSize: 11
        font.weight: Font.DemiBold
      }
      Text {
        width: parent.width
        text: win.questionText()
        textFormat: Text.PlainText
        wrapMode: Text.Wrap
        maximumLineCount: 6
        elide: Text.ElideRight
        color: Theme.text
        font.family: Theme.font
        font.pixelSize: 13
        lineHeight: 1.4
      }
      Row {
        anchors.right: parent.right
        spacing: 6

        Rectangle {
          width: denyText.implicitWidth + 24
          height: 30
          radius: 9
          color: denyArea.containsMouse ? Theme.hover : Theme.field
          Text { id: denyText; anchors.centerIn: parent; text: win.say("confirm.deny", "Deny"); textFormat: Text.PlainText; color: Theme.text; font.family: Theme.font; font.pixelSize: 13 }
          MouseArea { id: denyArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: win.answer(false) }
        }
        Rectangle {
          width: allowText.implicitWidth + 24
          height: 30
          radius: 9
          color: Theme.accent
          opacity: win.armed ? (allowArea.containsMouse ? 0.9 : 1) : 0.5
          Text { id: allowText; anchors.centerIn: parent; text: win.say("confirm.allow", "Allow"); textFormat: Text.PlainText; color: Theme.inkOnAccent; font.family: Theme.font; font.pixelSize: 13; font.weight: Font.DemiBold }
          // Only a mouse click: this is not a focusable button, so no key presses it.
          MouseArea { id: allowArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: if (win.armed) win.answer(true) }
        }
      }
    }
  }
}
