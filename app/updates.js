// Update checks of the desktop app (src/update.js). With the autoUpdate setting on, a check runs FIRST_MS after start
// and then every EVERY_MS. A found update shows one notice and a tray item; only a click of the user downloads and
// installs it. A failed check that the user did not ask for logs one line and shows nothing.
// Only one check or download runs at a time, and only a file that download() verified goes to install().
import { rm } from 'node:fs/promises';
import * as update from '../src/update.js';

export const FIRST_MS = 60_000;
export const EVERY_MS = 6 * 60 * 60_000;
const STEP = 25; // the download shows its progress in steps of this many percent

// current: the app version. enabled(): the autoUpdate setting now. dir: the download folder (only update files).
// notify({ key, vars, kind, asked }): a feed line (an i18n key). offer(): the found version changed (tray item).
// apply(result of install()): restart, quit or show the file.
export function updater({ current, enabled, dir, notify, offer, apply, log = console.error, feed = update.githubFeed(),
  kind = update.installKind(), platform, keys, install = update.install, firstMs = FIRST_MS, everyMs = EVERY_MS }) {
  let busy = null; // the running check or download
  let found = null; // the last `available` result of check()
  let told = null; // the version of the last notice, so each version shows once
  const timers = [];
  const say = (key, vars, style, asked) => notify({ key, vars, kind: style, asked });
  const opts = { current, feed, kind, ...(platform && { platform }), ...(keys && { keys }) };

  async function check({ asked = false } = {}) {
    if (busy) { if (asked) say('update.busy', {}, 'error', true); return null; }
    let r;
    busy = 'check';
    try { r = await update.check(opts); } catch (err) {
      log(`pilot: update check failed: ${err?.message ?? err}`);
      if (asked) say('update.checkFailed', { error: err?.message ?? String(err) }, 'error', true);
      return null;
    } finally { busy = null; }
    const before = found?.version ?? null;
    found = r.status === 'available' ? r : null;
    if ((found?.version ?? null) !== before) offer();
    const fresh = r.version && r.version !== told;
    if (r.status === 'available' && (asked || fresh)) say('update.available', { version: r.version }, 'claude', asked);
    else if (r.status === 'no_build' && (asked || fresh)) say('update.manual', { version: r.version, page: r.page }, 'claude', asked);
    else if (r.status === 'up_to_date' && asked) say('update.upToDate', {}, 'action', true);
    else if (r.status === 'no_key') { if (asked) say('update.noKey', { page: r.page }, 'error', true); else log('pilot: this build has no update key, so updates are not checked'); }
    if (r.status === 'available' || r.status === 'no_build') told = r.version;
    return r;
  }

  // The click on "Update to <version>": download, verify, install, then apply (the app quits or restarts).
  async function run() {
    const f = found;
    if (!f) return null;
    if (busy) { say('update.busy', {}, 'error', true); return null; }
    busy = 'download';
    try {
      await rm(dir, { recursive: true, force: true }); // the files of an earlier download
      let shown = -1;
      const progress = (got, total) => {
        const percent = Math.floor((got / total) * (100 / STEP)) * STEP;
        // Only the first step opens the panel: the next ones do not take the focus again.
        if (percent > shown) { say('update.downloading', { version: f.version, percent }, 'action', shown < 0); shown = percent; }
      };
      const file = await update.download(f, dir, { feed, onProgress: progress });
      const res = await install(file, kind);
      say(res.action === 'reveal' ? 'update.reveal' : 'update.installing', { version: f.version, path: res.path ?? '' }, 'claude', true);
      await apply(res);
      return res;
    } catch (err) {
      log(`pilot: update failed: ${err?.message ?? err}`);
      say('update.failed', { error: err?.message ?? String(err) }, 'error', true);
      return null;
    } finally { busy = null; }
  }

  function start() {
    const auto = () => { if (enabled() === true) check(); };
    timers.push(setTimeout(auto, firstMs), setInterval(auto, everyMs));
    for (const t of timers) t.unref?.();
  }
  function stop() { for (const t of timers.splice(0)) clearTimeout(t); }

  return { check, run, start, stop, get version() { return found?.version ?? null; }, get busy() { return busy; } };
}
