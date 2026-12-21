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
//   * rejects every other failure with an ApiError (status + parsed body).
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
  const res = await globalThis.fetch(url, init);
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
