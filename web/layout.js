/**
 * layout.js — the app's ONE phone breakpoint (docs/11 B).
 *
 * A viewport is a phone when it is at most 760px wide (any portrait phone, a narrow window) or at
 * most 500px high (a phone held sideways: 844x390 is wide but has no room for a desktop layout).
 * Everything else — tablets, laptops, desktops — gets the wide layout.
 *
 * Every consumer uses these, never its own number:
 *   - practice.js's isCompact() (the artboard scaling) is isPhoneSize;
 *   - song-mobile.js's isPhone() (song.js's hand-over) is isPhone;
 *   - every stylesheet's media query is spelled exactly PHONE_QUERY (phone-only rules) or
 *     WIDE_QUERY (its complement; ui.css is mobile-first and only ever adds wide rules).
 * web/tests/test_layout.mjs reads every stylesheet and fails on any other number.
 */

export const PHONE_MAX_PX = 760;
export const PHONE_MAX_HEIGHT_PX = 500;

/** Phone-only rules. CSS cannot import a constant, so the stylesheets repeat this string. */
export const PHONE_QUERY = `(max-width: ${PHONE_MAX_PX}px), (max-height: ${PHONE_MAX_HEIGHT_PX}px)`;
/** Its exact complement: rules a wide screen adds on top of the phone base. */
export const WIDE_QUERY = `(min-width: ${PHONE_MAX_PX + 1}px) and (min-height: ${PHONE_MAX_HEIGHT_PX + 1}px)`;

/** The pure rule, for a given size. */
export function isPhoneSize(w, h) {
  return w <= PHONE_MAX_PX || h <= PHONE_MAX_HEIGHT_PX;
}

/** The practice screen's name for the same predicate (defaults to the current window). */
export function isCompact(w = globalThis.window?.innerWidth, h = globalThis.window?.innerHeight) {
  return isPhoneSize(w, h);
}

/** Is the current window a phone? false with no window (node tests). */
export function isPhone() {
  const win = globalThis.window;
  if (!win) return false;
  if (typeof win.matchMedia === 'function') return win.matchMedia(PHONE_QUERY).matches;
  return isPhoneSize(win.innerWidth, win.innerHeight);
}
