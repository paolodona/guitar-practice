/**
 * web/deploy.js -- notice a new deploy, and pick up its code at the next screen change.
 *
 * A browser keeps every ES module it has loaded until the page reloads, and the router loads each
 * screen with a dynamic import(). So a tab left open across a deploy can mix two deploys: found in
 * production 2026-12-22, a tab opened on the practice screen had the OLD song-mobile.js; going to a
 * song page fetched the NEW song.js, which imports `listTapAction` from it, and the page failed
 * with "does not provide an export named 'listTapAction'". The static files are `no-cache`
 * (hosted/static.py), so a full load always gets one consistent deploy -- the problem is only ever
 * a page that has not reloaded.
 *
 * Two layers, both used by app.js's route():
 *
 * 1. createDeployWatch: remember the server's `git_ref` (GET /api/v1/health) when the page loads,
 *    ask again at most once a minute (on a screen change, and when the tab comes back to the
 *    front), and once it differs, the next screen change is a full page load instead of a soft
 *    one. Never in the middle of a screen: reloading the practice screen while it plays would cut
 *    the audio, and a screen change is the moment you have already left it.
 * 2. isStaleCodeError + claimReload: the safety net for a change that lands between two checks.
 *    A screen whose code fails to load in a way only a mixed deploy explains reloads the page
 *    once by itself; a second failure soon after shows the router's error page as before, so it
 *    can never loop. A real bug (a TypeError in mount(), an API 404) is never hidden by a reload.
 */

/** At most one health request a minute per tab. */
export const CHECK_EVERY_MS = 60_000;
/** One automatic reload per this window: long enough to stop a loop, short enough that the next
 *  deploy gets its own. */
export const RELOAD_GUARD_MS = 30_000;
const RELOAD_KEY = 'practice.autoReloadAt';

/**
 * @param {{fetchRef: () => Promise<string>, now?: () => number, everyMs?: number}} opts
 *   `fetchRef` answers the server's current git_ref, or throws when it cannot be reached.
 */
export function createDeployWatch({ fetchRef, now = () => Date.now(), everyMs = CHECK_EVERY_MS }) {
  let bootRef = null;
  let stale = false;
  let last = -Infinity;
  let pending = null;

  async function read() {
    try { return (await fetchRef()) || null; } catch { return null; }
  }
  function settle(ref) {
    if (!ref) return; // unreachable is never a change
    if (bootRef === null) bootRef = ref; // boot failed: the first answer is this page's version
    else if (ref !== bootRef) stale = true;
  }

  const watch = {
    async boot() { last = now(); settle(await read()); },
    /** Ask the server unless it was asked within the minute. Resolves to isStale(). */
    check() {
      if (stale) return Promise.resolve(true);
      if (pending) return pending;
      if (now() - last < everyMs) return Promise.resolve(false);
      last = now();
      pending = read().then((ref) => { settle(ref); pending = null; return stale; });
      return pending;
    },
    /** check(), but never hold a screen change up longer than `ms`: a slow answer counts next time. */
    checkWithin(ms) {
      return Promise.race([watch.check(), new Promise((r) => { setTimeout(() => r(stale), ms); })]);
    },
    isStale: () => stale,
  };
  return watch;
}

/**
 * Did this screen fail to load because the page holds an older deploy's modules? A missing
 * export (Chrome/Firefox/Safari all say it as a SyntaxError at link time), or a module that could
 * not be fetched at all (renamed or removed by a deploy). Offline, a fetch failure is just
 * offline, and a reload would only swap our error page for the browser's own.
 * @param {unknown} err
 * @param {boolean} online navigator.onLine
 */
export function isStaleCodeError(err, online) {
  if (!err || typeof err !== 'object') return false;
  const message = String(/** @type {any} */ (err).message || '');
  if (err instanceof SyntaxError && /export named|import/i.test(message)) return true;
  if (!online) return false;
  return /dynamically imported module|Importing a module script failed/i.test(message);
}

/**
 * May the router reload automatically now? Yes at most once per RELOAD_GUARD_MS, remembered in
 * sessionStorage so it survives the reload it allows. No storage, no automatic reload: without
 * the memory there is no guard against a loop.
 * @param {{getItem(k: string): string|null, setItem(k: string, v: string): void} | null} storage
 * @param {() => number} now
 */
export function claimReload(storage, now = () => Date.now()) {
  if (!storage) return false;
  try {
    const at = Number(storage.getItem(RELOAD_KEY) || 0);
    if (now() - at < RELOAD_GUARD_MS) return false;
    storage.setItem(RELOAD_KEY, String(now()));
    return true;
  } catch {
    return false;
  }
}
