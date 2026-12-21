pragma Singleton

import QtQuick
import Quickshell
import Quickshell.Io

// The colours of Pilot in a dark and a light palette. `mode` is the theme setting (shell.qml binds it): "dark",
// "light", or "system", which follows the freedesktop colour scheme and its changes. test/theme.test.js reads the two
// palettes below and checks WCAG AA (4.5:1) for each text colour on each surface it is drawn on.
Singleton {
  id: root

  property string mode: "system"
  // Prefix of the layer namespaces; PILOT_NAMESPACE gives a dev copy its own, so window rules of the live overlay
  // do not apply to it.
  readonly property string ns: Quickshell.env("PILOT_NAMESPACE") || "pilot"
  // The system scheme until the first answer: dark, the look Pilot had before the setting.
  property bool systemDark: true
  readonly property bool dark: mode === "dark" || (mode === "system" && systemDark)

  readonly property var palettes: ({
    dark: {
      glass: "#f00f0f12", solid: "#0f0f12", border: "#14ffffff", hover: "#0fffffff", pressed: "#1affffff",
      field: "#0affffff", well: "#06ffffff", peekBg: "#08080a",
      text: "#ececef", dim: "#a5a5ae", faint: "#8a8a94",
      accent: "#a78bfa", accentSoft: "#24a78bfa", accentLine: "#80a78bfa", onAccent: "#16161a",
      error: "#f07a7a", errorLine: "#80f07a7a", ok: "#7fc99a", focus: "#71717a"
    },
    light: {
      glass: "#f5fafafb", solid: "#fafafb", border: "#1f000000", hover: "#0f000000", pressed: "#1a000000",
      field: "#0a000000", well: "#06000000", peekBg: "#e4e4e8",
      text: "#1b1b1f", dim: "#52525b", faint: "#64646d",
      accent: "#6d28d9", accentSoft: "#1f6d28d9", accentLine: "#806d28d9", onAccent: "#ffffff",
      error: "#b82626", errorLine: "#80b82626", ok: "#26693f", focus: "#71717a"
    }
  })
  readonly property var p: dark ? palettes.dark : palettes.light

  readonly property color glass: p.glass
  readonly property color solid: p.solid // panels with many rows: text over a busy page must stay readable
  readonly property color border: p.border
  readonly property color hover: p.hover
  readonly property color pressed: p.pressed
  readonly property color field: p.field // buttons and fields at rest
  readonly property color well: p.well // the feed box
  readonly property color peekBg: p.peekBg
  readonly property color text: p.text
  readonly property color dim: p.dim
  readonly property color faint: p.faint
  readonly property color accent: p.accent
  readonly property color accentSoft: p.accentSoft
  readonly property color accentLine: p.accentLine
  readonly property color onAccent: p.onAccent // text and glyphs on an accent fill
  // The same colour under a name QML can read: "on" + a capital letter is a signal handler name, so Theme.onAccent
  // gives no colour in a binding (black). New code uses inkOnAccent.
  readonly property color inkOnAccent: p.onAccent
  readonly property color error: p.error
  readonly property color errorLine: p.errorLine
  readonly property color ok: p.ok
  // Keyboard focus and selection rings: zinc-500 in both themes, never the accent or green.
  readonly property color focus: p.focus
  // The agent cursor sits on any page in any theme: a white outline and a black shadow keep it visible.
  readonly property color outline: "#ffffff"
  readonly property color shadow: "#000000"
  readonly property int radius: 14
  readonly property int motion: 180
  readonly property string font: "Inter"

  // The scheme from gsettings, or from the desktop portal where gsettings has no such key; each tool prints the
  // value once and then each change, so the theme follows without polling.
  Process {
    running: root.mode === "system"
    command: ["sh", "-c", "if gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null; then "
      + "exec gsettings monitor org.gnome.desktop.interface color-scheme; fi; "
      + "echo \"portal $(gdbus call --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop "
      + "--method org.freedesktop.portal.Settings.ReadOne org.freedesktop.appearance color-scheme)\"; "
      + "exec gdbus monitor --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop"]
    stdout: SplitParser {
      onRead: line => {
        // gsettings: 'prefer-dark', 'prefer-light' or 'default'. Portal: 1 dark, 2 light, 0 no preference.
        const named = /'(prefer-dark|prefer-light|default)'/.exec(line)
        if (named) { root.systemDark = named[1] === "prefer-dark"; return }
        const portal = /^portal|'org\.freedesktop\.appearance', 'color-scheme'/.test(line) ? /uint32 (\d)/.exec(line) : null
        if (portal) root.systemDark = portal[1] === "1"
      }
    }
  }
}
