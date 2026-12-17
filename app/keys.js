// Settings hotkeys ("SUPER + ALT + SPACE", SPEC.md v0.3) -> Electron accelerators ("Super+Alt+Space").
const NAMES = {
  SUPER: 'Super', ALT: 'Alt', CTRL: 'Control', SHIFT: 'Shift', SPACE: 'Space', RETURN: 'Return', ESCAPE: 'Escape',
  TAB: 'Tab', BACKSPACE: 'Backspace', GRAVE: '`', MINUS: '-', EQUAL: '=', COMMA: ',', PERIOD: '.', SLASH: '/',
  SEMICOLON: ';', APOSTROPHE: "'", BACKSLASH: '\\', BRACKETLEFT: '[', BRACKETRIGHT: ']', INSERT: 'Insert',
  DELETE: 'Delete', HOME: 'Home', END: 'End', PAGE_UP: 'PageUp', PAGE_DOWN: 'PageDown', UP: 'Up', DOWN: 'Down',
  LEFT: 'Left', RIGHT: 'Right',
};

export const accelerator = (hotkey) => hotkey.split(' + ').map((p) => NAMES[p] ?? p).join('+');

// each hotkey is a toggle. The talk and dictate keys start listening in their mode and stop it
// when it already listens in that mode; while the other mode listens they switch the mode and keep the mic on.
// state: the last `state` event (null before the first one). Returns the control command of the key.
const MODES = { talk: 'agent', dictate: 'dictate' };
export function command(name, state) {
  const mode = MODES[name];
  if (mode) return state?.listening && state.mode !== mode ? { cmd: 'mode', mode } : { cmd: 'listen', on: 'toggle', mode };
  if (name === 'stop') return { cmd: 'stop' };
  if (name === 'peek') return { cmd: 'peek', on: 'toggle' };
  return null;
}
