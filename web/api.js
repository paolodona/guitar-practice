// web/api.js — the one fetch wrapper for the hosted app (docs/09 section 4.3, task 1.7).
//
// Every call to the server goes through `api()`. It
//   * prefixes /api/v1 (a path that already starts with it is left alone),
//   * sends the session cookie (same-origin) and, for `json:`, a JSON body with its
//     content type; a FormData body goes through untouched, so the browser writes the
//     multipart boundary itself,
//   * turns a 401 into a navigation to /signin.html?return_to=<where I am> and then
//     NEVER settles (the page is leaving; no caller should keep running on a signed-out
//     answer). On the sign-in page itself it rejects instead, so it cannot loop,
//   * turns a 409 {"error":"confirm"} (docs/09 section 3.3, the confirm protocol) into a
//     rejected ConfirmNeeded carrying `affected`, `names` and the server's message, so a
//     dialog can ask and resend with `confirm_affected`,
//   * rejects every other failure with an ApiError (status + parsed body),
//   * and when there is no answer at all (the browser's "Failed to fetch"), retries a GET
//     once and otherwise rejects with a NetworkError that says so in plain words.
//
// It reads globalThis.fetch and globalThis.location at call time, which is what lets
// web/tests/test_api_wrapper.mjs stub them.

export const API_PREFIX = '/api/v1';
export const SIGNIN_PATH = '/signin.html';

export class ApiError extends Error {
  constructor(status, body, message) {
    super(message || (body && body.error) || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export class ConfirmNeeded extends ApiError {
  constructor(body) {
    super(409, body, body.message || 'This change needs confirmation');
    this.name = 'ConfirmNeeded';
    this.affected = body.affected;
    this.names = body.names || [];
  }
}

/**
 * No answer at all: the browser's own "Failed to fetch". Production's logs (2026-12-22) showed
 * these requests never reached Cloudflare or the server -- a phone resuming a frozen tab, or
 * changing network, sends its first request on a connection that is already dead. Said in
 * words a person can act on; the browser's TypeError stays as `cause`.
 */
export class NetworkError extends Error {
  constructor(cause) {
    super('No connection to the server. Check your connection and try again.', { cause });
    this.name = 'NetworkError';
  }
}

/** How long a read waits before its one retry. An object so the tests can set it to 0. */
export const NETWORK_RETRY = { delayMs: 800 };

/**
 * fetch, with ONE retry for a read that got no answer. Never for a write (a rep or an edit that
 * may already have landed must not be sent twice), never for an abort (the caller asked for it),
 * and never for an HTTP error (that is an answer; the server is there).
 */
async function fetchOnce(url, init) {
  try {
    return await globalThis.fetch(url, init);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err; // AbortError and the like: not a lost connection
    if (init.method !== 'GET') throw new NetworkError(err);
    await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY.delayMs));
    try {
      return await globalThis.fetch(url, init);
    } catch (again) {
      if (!(again instanceof TypeError)) throw again;
      throw new NetworkError(again);
    }
  }
}

export function toSignIn() {
  const loc = globalThis.location;
  if (loc.pathname === SIGNIN_PATH) return false;
  loc.assign(`${SIGNIN_PATH}?return_to=${encodeURIComponent(loc.pathname + (loc.search || ''))}`);
  return true;
}

async function readBody(res) {
  if (res.status === 204) return null;
  const type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
  if (!type.includes('application/json')) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function api(path, { method = 'GET', json, body, headers = {}, signal } = {}) {
  const init = { method, credentials: 'same-origin', headers: { ...headers }, signal };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = body;
  }
  const url = path.startsWith(API_PREFIX) ? path : API_PREFIX + path;
  const res = await fetchOnce(url, init);
  if (res.ok) {
    const parsed = await readBody(res);
    if (parsed !== null || res.status === 204) return parsed;
    return res;
  }
  const parsed = await readBody(res);
  if (res.status === 401 && toSignIn()) return new Promise(() => {});
  if (res.status === 409 && parsed && parsed.error === 'confirm') throw new ConfirmNeeded(parsed);
  throw new ApiError(res.status, parsed);
}

/**
 * A plain fetch that still honours the session: the same-origin cookie goes with it, and a
 * 401 leaves for the sign-in page exactly as `api()` does (and never settles). It returns
 * the raw `Response`, which is what the audio paths need: `api()` parses JSON and so cannot
 * tell a 200 from a 202, and the render engine's whole protocol is in the status
 * (docs/09 section 5.4: 200 {key,url}, 202 poll, 422 off-grid). Nothing else is
 * interpreted here; a 4xx other than 401 comes back as a normal not-ok response.
 */
export async function rawFetch(url, init = {}) {
  const res = await globalThis.fetch(url, { credentials: 'same-origin', ...init });
  if (res.status === 401 && toSignIn()) return new Promise(() => {});
  return res;
}
