import QtQuick
import Quickshell
import Quickshell.Io

// Pilot overlay: the widget pill and panel, the Claude cursor on the user's desktop
// and the peek view of Claude's own desktop. Run with
// `quickshell -p ~/.local/share/pilot/shell`.
ShellRoot {
  Pilot { id: pilot }

  // The theme setting picks the palette; "system" follows the desktop.
  Binding { target: Theme; property: "mode"; value: pilot.theme }

  Widget { id: widget; pilot: pilot }

  PeekWindow { pilot: pilot; widget: widget }

  CursorOverlay { pilot: pilot }

  Popups { pilot: pilot }

  UpdateBadge {}

  // `quickshell -p <dir> ipc call pilot <fn>`: lets a hotkey open the panel
  // and lets tests drive the same send path as the text field.
  IpcHandler {
    target: "pilot"

    function toggle(): void { widget.toggle() }
    function open(): void { widget.open() }
    function close(): void { widget.close() }
    function send(text: string): bool { return widget.submitText(text) }
    function settings(): void { widget.openSettings() }
    // Test hook: a headless compositor has no pointer, so the tooltip of the pill is shown from here.
    function hover(on: bool): void { widget.hoverHook = on }
    // Test hooks for the shortcut recorder: start recording a field (talk,
    // dictate, stop, peek), then feed one key press (Qt key code and
    // modifier flags) through the same handler as a real key press.
    function record(field: string): bool {
      const f = widget.recorder(field)
      if (!f) return false
      f.start()
      return true
    }
    function recordKey(field: string, key: int, mods: int): string {
      const f = widget.recorder(field)
      return f ? f.handleKey(key, mods) : "no field"
    }
    function status(): string {
      return JSON.stringify({ connected: pilot.connected, listening: pilot.listening, mode: pilot.mode,
        voice: pilot.voice, agent: pilot.agent, peek: pilot.peek, expanded: widget.expanded,
        feed: pilot.feed.count, line: pilot.lineText, view: widget.view, settings: pilot.settings,
        settingsErrors: pilot.settingsErrors, pillShown: widget.pillShown, orb: widget.orbState, orbTip: widget.orbTip })
    }
  }
}
