// The user's pointer and focus, on every OS: the agent cursor glides to a target first, an action stops when the user moved the
// mouse (user input wins), and a click borrows the user's pointer for one moment and gives it and the user's focus back.
// A subclass supplies the OS parts: userPos(), userMove(x, y), active() (id of the user's focused window) and focusAddr(id).
import { EventEmitter } from 'node:events';

const GLIDE_MS = 300, QUIET_MS = 2000;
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
  }

  // The user's own mouse or keyboard input (an OS input watch reports it). The running and the next actions stop.
  userInput({ kind, at = Date.now() }) {
    this.userInputAt = { kind, at };
  }

  // Throw when the user used the mouse or keyboard since `since` or in the last 2 s.
  checkInput(since = Date.now() - QUIET_MS) {
    const u = this.userInputAt;
    if (u && u.at >= since) throw new Error(u.kind === 'keyboard' ? 'The user is using the keyboard' : 'The user is using the mouse');
  }

  // User input wins: when the cursor is not where Pilot left it and moved in the last 2 s, stop.
  async guard() {
    this.checkInput();
    let pos = await this.userPos();
    const same = (a, b) => a && b && a.x === b.x && a.y === b.y;
    if (!this.userSet || same(pos, this.userSet)) { this.userSeen = null; return pos; }
    if (!same(pos, this.userSeen)) this.userSeen = { ...pos, at: Date.now() };
    while (Date.now() - this.userSeen.at < QUIET_MS) {
      await sleep(250);
      const now = await this.userPos();
      if (!same(now, pos)) { this.userSeen = { ...now, at: Date.now() }; throw new Error('The user is using the mouse'); }
      pos = now;
    }
    return pos;
  }

  // Glide the overlay cursor to x,y, wait for it, make sure the user did not take the mouse meanwhile. Returns the user's position.
  async glide(x, y, phase = 'move') {
    const from = await this.guard();
    this.userUsed = true;
    this.emit('cursor', { desktop: 'user', x, y, phase: 'move' });
    const t = Date.now();
    await sleep(GLIDE_MS);
    this.checkInput(t);
    const now = await this.userPos();
    if (now.x !== from.x || now.y !== from.y) throw new Error('The user is using the mouse');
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
