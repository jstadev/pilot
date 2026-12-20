// The user's pointer and focus, on every OS: the agent cursor glides to a target first, and a click borrows the user's pointer
// for one moment and gives it and the user's focus back. The user's own input never stops an action: the action waits until
// the user's input pauses (PAUSE_MS), then borrows the pointer for as short a time as it can. No OS gives two pointers, so
// this is the last method of Pilot, after the web tools and the accessibility actions of src/elements.js.
// A subclass supplies the OS parts: userPos(), userMove(x, y), active() (id of the user's focused window) and focusAddr(id).
import { EventEmitter } from 'node:events';

export const GLIDE_MS = 300;
// The user's input must pause this long before Pilot borrows the pointer.
export const PAUSE_MS = 350;
// After this long the wait goes on in silence (no error, no event). After HARD_MS the action goes on anyway: it needs only
// a short borrow, and a turn must not hang for ever.
export const WAIT_MS = 20000, HARD_MS = 5 * 60 * 1000;
const POLL_MS = 50;
// After an input tool returns, its events still pass the OS input stack: wait this long before the pointer goes back.
const SETTLE_MS = 20;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class UserPointer extends EventEmitter {
  constructor() {
    super();
    this.userSet = null;          // last position Pilot set on the user's screen
    this.userSeen = null;         // { x, y, at } first time the position differed from userSet
    this.userUsed = false;
    this.target = null;           // the user's window that the agent last clicked or focused: keys and text go there
    this.away = null;             // ms the user's pointer was away during the last borrowed action
    this.userInputAt = null;      // { kind, at } the user's last own input that an OS input watch reported
    this.waited = 0;              // ms the last quiet() waited for the user's input to pause
  }

  // The user's own mouse or keyboard input (an OS input watch reports it). The next action waits for it to pause.
  userInput({ kind, at = Date.now() }) {
    this.userInputAt = { kind, at };
  }

  // Wait until the user's input pauses for PAUSE_MS: the mouse stands still, and no input watch reported a key or a
  // movement. No wait when the pointer is where Pilot left it. Never throws for the user's input. Returns the user's position.
  async quiet() {
    const t0 = Date.now();
    const same = (a, b) => a && b && a.x === b.x && a.y === b.y;
    for (;;) {
      const now = Date.now();
      const input = this.userInputAt;
      let wait = input ? input.at + PAUSE_MS - now : 0;
      const pos = await this.userPos();
      if (this.userSet && same(pos, this.userSet)) this.userSeen = null;
      else {
        if (!same(pos, this.userSeen)) this.userSeen = { ...pos, at: Date.now() };
        wait = Math.max(wait, this.userSeen.at + PAUSE_MS - Date.now());
      }
      if (wait <= 0 || Date.now() - t0 >= HARD_MS) { this.waited = Date.now() - t0; return pos; }
      await sleep(Math.min(wait, POLL_MS));
    }
  }

  // Glide the overlay cursor to x,y, wait for it, wait again when the user took the mouse meanwhile. Returns the user's position.
  // announced: the caller already moved the overlay cursor and waited GLIDE_MS (a try without the pointer that did not land).
  async glide(x, y, phase = 'move', announced = false) {
    await this.quiet();
    this.userUsed = true;
    if (!announced) {
      this.emit('cursor', { desktop: 'user', x, y, phase: 'move' });
      await sleep(GLIDE_MS);
    }
    const now = await this.quiet();
    if (phase !== 'move') this.emit('cursor', { desktop: 'user', x, y, phase });
    return now;
  }

  // The user's focus and pointer back. A focus change can warp the pointer; moving it when it did not move would focus the
  // window under it again (follow_mouse).
  async giveBack(userWin, home) {
    if (userWin) await this.focusAddr(userWin);
    const p = await this.userPos();
    if (p.x !== home.x || p.y !== home.y) await this.userMove(home.x, home.y);
  }

  // Act in the user's window id that may not have the focus: focus it, act, give the user's focus and pointer back.
  async within(id, userWin, act) {
    const move = id !== userWin;
    const home = move ? await this.userPos() : null;
    if (move) await this.focusAddr(id);
    try {
      return await act();
    } finally {
      if (move) await this.giveBack(userWin, home);
    }
  }

  // Borrow the user's pointer: move it to x,y, act, and put it back at once. The window that has the focus right after the
  // act (follow_mouse or the click gave it) is the target. If the user's focus did not come back with the user's pointer, give it
  // back (refocus false keeps it: a right-click menu closes when its window loses focus).
  async borrow(home, x, y, act, { refocus = true } = {}) {
    // The user may have moved the pointer since the glide: wait for the pause and put it back where it is now.
    home = await this.quiet().catch(() => home);
    const userWin = await this.active();
    const t = Date.now();
    let hit = null;
    try {
      await this.userMove(x, y);
      await act();
      await sleep(SETTLE_MS);
      hit = await this.active();
    } finally {
      await this.userMove(home.x, home.y);
      this.away = Date.now() - t;
    }
    this.target = hit ?? userWin;
    const now = await this.active();
    if (refocus && userWin && now && now !== userWin) await this.giveBack(userWin, home);
  }

  // Hide the overlay cursor on the user's screen (after a turn that used it).
  hideCursor() {
    if (!this.userUsed) return;
    this.userUsed = false;
    this.emit('cursor', { desktop: 'user', x: this.userSet?.x ?? 0, y: this.userSet?.y ?? 0, phase: 'hide' });
  }
}
