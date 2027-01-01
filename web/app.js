/**
 * app.js — router, fetch helper, screen mounting.
 *
 * D0 owns this file's cross-unit contract in full (the route table and the
 * fetch helper below are real, not stubs — they are exactly the "small
 * table" and "fetch helper" the plan's Group D brief asks D0 to fix). D1
 * ("the shell") wires `start()` into web/index.html and may adjust its
 * body, but ROUTES / get / post are ground truth: every screen and every
 * other web/*.js module reads or calls these, never `fetch` directly.
 *
 * ---- Contract 1: the screen shape ----
 * Every web/screens/*.js exports `mount(el, payload)`, called with the
 * screen's root element and the already-parsed JSON payload for its route
 * (see each route's `loadPayload` below). `mount` returns either nothing,
 * or an `unmount` function (`() => void`) the router calls before mounting
 * the NEXT screen, so a screen can tear down timers/listeners/audio nodes
 * it started. `payload` additionally carries a `params` key: the route's
 * named regex capture groups (e.g. `{slug: 'cant-stop'}` for `#/song/…`,
 * `{slug, sectionId}` for `#/practice/…/…`) — the endpoint JSON alone has
 * no way to carry the sectionId a practice route names, so the router
 * merges params in rather than changing mount()'s two-argument shape.
 *
 * ---- Hosted target (docs/09 task 2.9) ----
 * Every call goes through web/api.js against /api/v1 (cookie session; a 401 leaves for the
 * sign-in page; a 409 {error:"confirm"} is a ConfirmNeeded). Song and setlist ids replace
 * slugs: the hosted song payload keeps a `slug` field that carries the song ID, so the
 * route params and screens below still say `slug` where they mean "song id". `/auth/me`
 * is read once at start(); its `capabilities` decide which routes exist at all
 * (`requires` on a route, `matchRoute`) -- a hidden screen is not routable, not merely
 * unlinked. All false in v1.
 *
 * The old local `woodshed serve` app is NOT supported by this front end: its endpoints
 * (/api/setlist/<slug>, /api/render returning bytes, slug-keyed ledger posts) have different
 * shapes, not just a different base. See the task 2.9 report.
 *
 * ---- Contract 2: routes ----
 * Hash-based, matched against `location.hash` with the leading '#' and
 * leading '/' stripped down to nothing (`'#/song/x'` -> pattern tested
 * against `'/song/x'`). `loadModule` is a dynamic import() so the initial
 * page load does not pull in every screen; `loadPayload` resolves to
 * exactly what `mount`'s payload becomes (before params are merged in).
 * `#/capture` has no GET endpoint of its own for the router to fetch (it
 * fetches its own state after mounting, since that state changes while you
 * watch it) — its loadPayload is `async () => ({})`. Every other route
 * resolves a real endpoint. `#/`'s loadPayload (Phase 1, F2) resolves the
 * "current setlist" — a per-viewer preference, not itself a route, see
 * dashboard.js's decision 1 — from localStorage, falling back to the first
 * setlist GET /api/setlists returns; `{setlists: []}` when there are none
 * yet, which dashboard.js renders as an empty state rather than fetching a
 * dashboard payload for a setlist that doesn't exist.
 */

import { attach } from './keys.js';
import { linkClickHandler } from './nav.js';
import { createDeployWatch, isStaleCodeError, claimReload } from './deploy.js';
import { api, toSignIn } from './api.js';
import { connect as connectLive } from './live.js';
import { start as startDevices, capabilities as deviceCapabilities, mergeCapabilities } from './devices.js';

const SCREEN_ROOT_ID = 'screen-root';
const SETLIST_STORAGE_KEY = 'woodshed:setlist';

/**
 * The viewer's remembered "current setlist" slug, or null if none is set
 * (or storage is unavailable). A per-viewer preference, not part of any
 * route -- see dashboard.js's decision 1. Read by the dashboard route
 * below, by song.js/practice.js (to ask `/api/song` for the right shift
 * and to know where the transpose stepper's `POST /api/shift` should
 * write), and written by dashboard.js's pill click.
 * @returns {string | null}
 */
export function currentSetlist() {
  try {
    return localStorage.getItem(SETLIST_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Remember *slug* as the viewer's current setlist.
 * @param {string} slug
 */
export function setCurrentSetlist(slug) {
  try {
    localStorage.setItem(SETLIST_STORAGE_KEY, slug);
  } catch {
    // private window / storage disabled -- the choice still applies for
    // the rest of this page's lifetime via whatever in-memory state the
    // caller already holds; only remembering it across visits is lost.
  }
}

/** `?setlist=<currentSetlist()>`, or '' when there is none -- shared by the
 * song and practice routes below, both of which need it to resolve a real
 * shift (hosted `songs.py`'s `_playback`). The value is a setlist ID. */
function setlistQuery() {
  const id = currentSetlist();
  return id ? `?setlist=${encodeURIComponent(id)}` : '';
}

// ---- who is signed in, and what this deployment can do ------------------

/** Every capability `GET /auth/me` can report (docs/09 6.6). Anything absent or not
 * literally `true` is false: the client hides, it never guesses a feature on. */
export const CAPABILITY_KEYS = ['devices', 'capture', 'library_scan', 'spotify_import'];

let session = { signedIn: false, user: null, capabilities: {} };

/** Reduce whatever the server sent to a complete {key: boolean} map. */
export function normalizeCapabilities(raw) {
  const out = {};
  for (const key of CAPABILITY_KEYS) out[key] = !!(raw && raw[key] === true);
  return out;
}

/** @returns {{signedIn: boolean, user: any, capabilities: Record<string, boolean>}} */
export function getSession() { return session; }

/** What this deployment can do. `GET /auth/me` still reports `devices: false` for everyone (the
 * server cannot see the browser's Web MIDI permission), so the client ORs in what web/devices.js
 * found out itself: an agent is online, or Web MIDI is permitted (docs/09 6.6). */
export function capabilities() { return mergeCapabilities(session.capabilities, deviceCapabilities()); }

/** Test seam, and what loadSession() calls. */
export function setSession(me) {
  session = {
    signedIn: !!(me && me.signed_in),
    user: (me && me.user) || null,
    capabilities: normalizeCapabilities(me && me.capabilities),
  };
  return session;
}

/** Read `/auth/me` once. A failure to ask leaves every capability false (the safe side). */
export async function loadSession() {
  try {
    return setSession(await api('/auth/me'));
  } catch (err) {
    console.warn(`app.js: could not read /auth/me (${err && err.message}) -- no capabilities this session`);
    return setSession(null);
  }
}

/** Sign out: drop the server session, then leave for the sign-in page. */
export async function signOut() {
  try {
    await api('/auth/logout', { method: 'POST' });
  } finally {
    globalThis.location.assign('/signin.html');
  }
}

/** The song payload as the screens read it. Hosted `shift` is `{value, source}`
 * (override > entry > derived); the screens want the number, so it is unwrapped here,
 * once, and the source is kept beside it. */
export function normalizeSong(payload) {
  const shift = payload.shift && typeof payload.shift === 'object' ? payload.shift : null;
  return {
    ...payload,
    shift: shift ? shift.value : (payload.shift ?? 0),
    shift_source: shift ? shift.source : null,
  };
}

/**
 * @typedef {Object} Route
 * @property {RegExp} pattern - tested against location.hash with the '#'
 *   stripped; named groups (`(?<slug>[^/]+)`) become `params`.
 * @property {string} [requires] - a capability key; when it is not true the route
 *   does not exist (see `matchRoute`).
 * @property {() => Promise<{mount: (el: HTMLElement, payload: any) => (void | (() => void))}>} loadModule
 * @property {(params: Record<string, string>) => Promise<any>} loadPayload
 */

/** @type {Route[]} */
export const ROUTES = [
  {
    pattern: /^\/$/,
    loadModule: () => import('./screens/dashboard.js'),
    loadPayload: async () => {
      const setlists = await get('/setlists');
      if (setlists.length === 0) return { setlists: [] };
      let id = currentSetlist();
      if (!id || !setlists.some((s) => s.id === id)) id = setlists[0].id;
      const dashboard = await get(`/setlists/${encodeURIComponent(id)}/dashboard`);
      return { setlists, currentSetlist: id, ...dashboard };
    },
  },
  {
    pattern: /^\/song\/(?<slug>[^/]+)$/,
    loadModule: () => import('./screens/song.js'),
    loadPayload: async (params) => normalizeSong(await get(`/songs/${encodeURIComponent(params.slug)}${setlistQuery()}`)),
  },
  {
    pattern: /^\/practice\/(?<slug>[^/]+)\/(?<sectionId>[^/]+)$/,
    loadModule: () => import('./screens/practice.js'),
    // Same endpoint as the song screen — there is no separate practice
    // payload; practice.js finds its section by params.sectionId within
    // payload.sections.
    loadPayload: async (params) => normalizeSong(await get(`/songs/${encodeURIComponent(params.slug)}${setlistQuery()}`)),
  },
  {
    // Task 3.6: the invite link, the people in a setlist, leaving, and (owner) the starting
    // settings every member begins from. Invites are the owner's to list, so a member's
    // payload carries `invites: null` rather than a request that would 404.
    pattern: /^\/share\/(?<id>[^/]+)$/,
    loadModule: () => import('./screens/setlist-share.js'),
    loadPayload: async (params) => {
      const id = encodeURIComponent(params.id);
      const [setlist, members] = await Promise.all([get(`/setlists/${id}`), get(`/setlists/${id}/members`)]);
      const invites = setlist.role === 'owner' ? await get(`/setlists/${id}/invites`) : null;
      return { setlist, members, invites };
    },
  },
  {
    // Task 5.5: pair a device, see which are online, the Program Change switch, revoke. Always
    // routable (you need it to get an agent in the first place); it loads its own state, which
    // changes while you watch it.
    pattern: /^\/devices$/,
    loadModule: () => import('./screens/devices.js'),
    loadPayload: async () => ({}),
  },
  {
    // The songs the GX-100 Bridge recorded on this computer (screens/recordings.js).
    pattern: /^\/recordings$/,
    loadModule: () => import('./screens/recordings.js'),
    loadPayload: async () => ({}),
  },
  // The neck's four pages (2026-12-26 on), web/tools.js: about the instrument, not a song or a setlist.
  ...Object.entries({
    fretboard: () => import('./screens/fretboard.js'),
    scales: () => import('./screens/scales.js'),
    triads: () => import('./screens/triads.js'),
    finder: () => import('./screens/finder.js'),
  }).map(([page, loadModule]) => ({
    pattern: new RegExp(`^/${page}$`),
    loadModule,
    loadPayload: async () => {
      const [state, settings] = await Promise.all([get('/fretboard'), get('/me/settings')]);
      return { state, settings: settings.fretboard };
    },
  })),
  {
    pattern: /^\/capture$/,
    requires: 'capture',
    loadModule: () => import('./screens/capture.js'),
    loadPayload: async () => ({}),
  },
  {
    pattern: /^\/library$/,
    requires: 'library_scan',
    loadModule: () => import('./screens/library.js'),
    // Phase 3, M3: every song, which of them still need audio, and the
    // state of the two ways in that are not capture (library_paths,
    // Spotify).
    loadPayload: async () => get('/api/library'),
  },
  {
    pattern: /^\/progress\/(?<slug>[^/]+)$/,
    loadModule: () => import('./screens/progress.js'),
    // Phase 2, K2: `<slug>` is a SONG here (the plan's module map fixes
    // the endpoint as per-song), and the screen's own range chips re-fetch
    // with `?weeks=` without going back through the router.
    loadPayload: async (params) => get(`/songs/${encodeURIComponent(params.slug)}/progress`),
  },
];

/**
 * GET *path* (relative to /api/v1) and parse the JSON body. Failures are web/api.js's:
 * an `ApiError` (`.status`, `.body`; `.message` is the server's `{error}`), a
 * `ConfirmNeeded` for a 409 confirm, and a navigation to the sign-in page for a 401.
 * @param {string} path
 * @returns {Promise<any>}
 */
export async function get(path) {
  return parsed(api(path));
}

/** POST *body* (JSON-encoded) to *path*; same error contract as get(). */
export async function post(path, body) {
  return parsed(api(path, { method: 'POST', json: body ?? {} }));
}

/** PUT *body* (JSON) to *path*. */
export async function put(path, body) {
  return parsed(api(path, { method: 'PUT', json: body ?? {} }));
}

/** PATCH *body* (JSON) to *path*. */
export async function patch(path, body) {
  return parsed(api(path, { method: 'PATCH', json: body ?? {} }));
}

/** DELETE *path*; `body` carries `expected_version` / `confirm_affected` when given. */
export async function del(path, body) {
  return parsed(api(path, body === undefined ? { method: 'DELETE' } : { method: 'DELETE', json: body }));
}

/** POST a `FormData` (multipart) body. Never sets Content-Type itself: `fetch` derives
 * the `multipart/form-data; boundary=...` from the body, and overriding it drops the boundary. */
export async function postForm(path, formData) {
  return parsed(api(path, { method: 'POST', body: formData }));
}

/** api() hands back the raw Response when a body is not labelled JSON; every caller here
 * wants the parsed body, so finish the job (a 204 is already `null`). */
async function parsed(call) {
  const out = await call;
  if (out && typeof out === 'object' && typeof out.json === 'function' && typeof out.ok === 'boolean') {
    return out.json();
  }
  return out;
}

/**
 * Match a location hash against ROUTES, skipping routes whose capability is off.
 * @returns {{route: Route, params: Record<string, string>} | null}
 */
export function matchRoute(hash = location.hash, caps = capabilities(), routes = ROUTES) {
  const path = hash.replace(/^#/, '') || '/';
  for (const route of routes) {
    // A route behind a capability that is not true does not exist: it neither
    // matches nor mounts, so typing #/capture into the bar gets "No such page".
    if (route.requires && caps[route.requires] !== true) continue;
    const m = path.match(route.pattern);
    if (m) return { route, params: m.groups ?? {} };
  }
  return null;
}

/** The previous screen's unmount, or null if it returned none. Module-private. */
let currentUnmount = null;

function escapeText(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/**
 * The page the router draws when there is no screen to show (docs/11 A): a route that does not
 * exist, or one whose payload or mount() threw. A plain message, the detail in small text, a
 * Reload button (`reload`: only when trying again could help) and a way back to the setlists.
 * Never a blank page that looks merely idle.
 */
export function routeErrorHtml({ title, detail, reload = false }) {
  // Built from ui.css's shared components (docs/11 B): page, card, sub, buttons. The only inline
  // style left is the centring, which no shared class does.
  return `
    <div class="ui-page" data-route-error style="display:flex;align-items:center;justify-content:center">
      <div class="ui-card" style="width:min(28rem,100%)">
        <div class="ui-title-name" style="white-space:normal">${escapeText(title)}</div>
        ${detail ? `<div class="ui-sub mono" data-route-error-detail style="margin-top:8px;overflow-wrap:anywhere">${escapeText(detail)}</div>` : ''}
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:22px">
          ${reload ? '<button type="button" class="ui-btn ui-btn--primary" data-route-reload>Reload</button>' : ''}
          <a href="#/" class="ui-btn" data-route-home>Back to setlists</a>
        </div>
      </div>
    </div>`;
}

/** The small-print line under "Couldn't load this page". Every access denial is a 404 (CLAUDE.md,
 * "every denial is a 404"), so a 404 says both things it can mean; anything else is its message. */
export function routeErrorDetail(err) {
  if (err && err.status === 404) return 'Not found: it may have been deleted, or it is not shared with you.';
  return (err && err.message) || String(err);
}

/** The deploy this page was loaded from, and whether the server has moved on (web/deploy.js). */
const deployWatch = createDeployWatch({
  fetchRef: async () => {
    const res = await fetch('/api/v1/health', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`health ${res.status}`);
    return (await res.json()).git_ref;
  },
});
/** How long a screen change may wait for that answer; a slower one counts at the next change. */
const DEPLOY_CHECK_WAIT_MS = 800;

function sessionStorageOrNull() {
  try { return globalThis.sessionStorage || null; } catch { return null; }
}

function showRouteError(el, opts) {
  el.innerHTML = routeErrorHtml(opts);
  const reload = el.querySelector && el.querySelector('[data-route-reload]');
  if (reload) reload.addEventListener('click', () => globalThis.location.reload());
  // When the page that failed IS the setlists page, href="#/" changes nothing, so no hashchange
  // fires and the link would do nothing: route again directly instead.
  const home = el.querySelector && el.querySelector('[data-route-home]');
  if (home) {
    home.addEventListener('click', (ev) => {
      const hash = globalThis.location.hash;
      if (hash && hash !== '#/' && hash !== '#') return; // a real navigation: hashchange routes it
      if (ev && ev.preventDefault) ev.preventDefault();
      route();
    });
  }
}

/**
 * Run one navigation: unmount the current screen (if it returned an
 * unmount function), resolve the new route's module + payload, mount it
 * into `#${SCREEN_ROOT_ID}`.
 *
 * A screen's mount() throwing, or a failed loadPayload() fetch, is caught HERE and drawn as
 * the router's error page (routeErrorHtml: "Couldn't load this page", the message, Reload and
 * Back to setlists) -- and still console.error'd in full, so it stays "fail loud": loud in the
 * console for whoever is debugging, and a page that says what happened for whoever is not.
 * Before docs/11 A it was left to propagate, which on a phone was a blank screen.
 * @returns {Promise<void>}
 */
export async function route() {
  const el = document.getElementById(SCREEN_ROOT_ID);
  if (!el) {
    throw new Error(`app.js: index.html has no #${SCREEN_ROOT_ID} to mount into`);
  }
  // A deploy since this page loaded: take this screen change as a full load, so the new screen
  // never runs against modules an older deploy left in memory (web/deploy.js). The hash has
  // already changed, so the reload lands on the screen being opened.
  await deployWatch.checkWithin(DEPLOY_CHECK_WAIT_MS);
  if (deployWatch.isStale()) {
    globalThis.location.reload();
    return;
  }
  if (currentUnmount) {
    const unmount = currentUnmount;
    currentUnmount = null;
    try { unmount(); } catch (err) { console.error('app.js: the previous screen failed to unmount', err); }
  }
  el.textContent = '';

  const matched = matchRoute();
  if (!matched) {
    showRouteError(el, { title: 'No such page', detail: location.hash || '#/' });
    return;
  }
  const { route: matchedRoute, params } = matched;
  try {
    const [payload, mod] = await Promise.all([
      matchedRoute.loadPayload(params),
      matchedRoute.loadModule(),
    ]);
    const result = mod.mount(el, { ...payload, params });
    currentUnmount = typeof result === 'function' ? result : null;
  } catch (err) {
    console.error(`app.js: could not load ${location.hash || '#/'}`, err);
    // The safety net for a deploy that landed between two checks: reload once, by itself.
    if (isStaleCodeError(err, globalThis.navigator?.onLine !== false) && claimReload(sessionStorageOrNull())) {
      globalThis.location.reload();
      return;
    }
    showRouteError(el, { title: 'Couldn\u2019t load this page', detail: routeErrorDetail(err), reload: true });
  }
}

/**
 * Wire `route()` to hashchange + initial load. Called once from
 * index.html.
 * @returns {void}
 */
export async function start() {
  // Who am I, and what can this deployment do? Before any route resolves, so a hidden
  // screen is never even loaded. A signed-out answer means the cookie went stale since
  // the shell was served: back to sign-in.
  const me = await loadSession();
  if (!me.signedIn && toSignIn()) return;
  // Remember which deploy this page runs, and ask again when the tab comes back to the front (a
  // phone left on the practice screen overnight): the next screen change then loads in full.
  deployWatch.boot();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') deployWatch.check();
  });
  attach(window);
  // The device layer (task 5.5) is started BEFORE the live socket so it hears the first
  // `agent` frame. It decides whether the foot controller arrives through the agent or through
  // Web MIDI (never both) and opens Web MIDI itself, fire-and-forget: midi.attach()'s own
  // contract is "never throws, never blocks" (no Web MIDI, a refused permission, no matching
  // port all degrade to no foot control this session), so the page is interactive on the
  // keyboard and mouse regardless of how long requestMIDIAccess takes.
  startDevices();
  // The live hub (task 3.5): one socket for the whole session, so a change another member
  // commits reaches whichever screen is open. It reconnects on its own; no WebSocket (or a
  // refused one) only means no live updates, never a broken page.
  if (typeof WebSocket !== 'undefined') connectLive();
  // Every in-app link replaces the history entry instead of adding one: Chrome for Android's
  // back-gesture screenshot on each new entry freezes the phone between screens (web/nav.js).
  document.addEventListener('click', linkClickHandler());
  window.addEventListener('hashchange', () => {
    route();
  });
  route();
}

export { SCREEN_ROOT_ID };
