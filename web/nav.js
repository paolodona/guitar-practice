/**
 * web/nav.js — in-app navigation that REPLACES the history entry instead of adding one.
 *
 * Chrome for Android takes a screenshot of the page on every new history entry (for the
 * back-gesture preview), and that readback now and then holds the next frame off the screen for
 * seconds, with every later tap queued behind it: the page looks frozen between screens.
 * Measured in the sibling ffantini app (commit ede5413, Galaxy S25, Chrome 159, real touches):
 * 41 of 62 navigations froze with pushState, 0 of 62 with replaceState.
 *
 * So nothing here ever adds an entry (Paolo's call, 2026-12-22): the on-screen ‹ goes up a level,
 * and Android's own Back leaves the app. `location.replace('#/…')` is a same-document fragment
 * navigation, so it still fires `hashchange` and app.js's route() runs exactly as before.
 * Never assign `location.hash` (that pushes); web/tests/test_nav.mjs checks every screen.
 */

/** Go to an in-app address (`#/…`) without adding a history entry. */
export function go(hash, loc = globalThis.location) {
  loc.replace(hash);
}

/**
 * The document-level click handler that turns a plain click on an `<a href="#/…">` into go().
 * Anything the browser should handle itself is left alone: a modified or middle click, a link
 * that opens elsewhere or downloads, a link off the app, or a click a screen already handled.
 */
export function linkClickHandler(loc = globalThis.location) {
  return (ev) => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href');
    if (!href || href[0] !== '#') return;
    if (a.hasAttribute('target') || a.hasAttribute('download')) return;
    ev.preventDefault();
    if (href !== loc.hash) go(href, loc);
  };
}
