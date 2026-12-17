// Platform: the desk the agent tools use (src/tools.js), per OS, plus dictation typing.
// Linux: Desk (the user's Hyprland, the agent's own sway desktop), typing by wtype. Windows and macOS: NativeDesk (native
// input, no second desktop: the agent's own environment is its headless browser and the shell).
import { Desk } from '../desk.js';
import { typeText } from '../type.js';
import { NativeDesk } from './native.js';

// runtime: the runtime dir (Linux). stateDir, ports: the browser profiles folder and the CDP ports of this instance (the
// browser tools read them from the desk). nut: a nut-js module for tests. The result is an EventEmitter with the Desk API
// (screenshot, click, move, drag, type, key, scroll, findText, windows, focus, launch, size, hideCursor, setPeek)
// and os, typeText(text, { space }), paste(text), ownEnvironment(): "desktop" or "browser".
export function platform({ os = process.platform, runtime, home, stateDir, ports, nut } = {}) {
  if (os === 'linux') {
    const desk = new Desk({ runtime, home, stateDir, ports });
    // wtype types any Unicode text in one run, so Linux needs no clipboard detour for long text.
    return Object.assign(desk, { os, typeText, paste: (text) => typeText(text), ownEnvironment: () => 'desktop' });
  }
  if (os === 'win32' || os === 'darwin') {
    const desk = new NativeDesk({ os, nut });
    return Object.assign(desk, { ...(stateDir && { stateDir }), ...(ports && { ports }), ownEnvironment: () => 'browser' });
  }
  throw new Error(`Pilot does not run on ${os}.`);
}
