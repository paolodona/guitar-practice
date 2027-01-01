// web/bridge.js — the client for the GX-100 Bridge (gx100 docs/18), protocol gx100-bridge/1.
//
// The Bridge is a small app on the computer the pedal is plugged into. This page reaches it over
// ws://127.0.0.1, with no server in between. It is used only once its pairing code has been
// pasted in Settings → Devices, so nobody else's browser ever asks for local network access.
//
// Two switches guard a patch change: the code pasted here, and "allow patch changes" in the
// Bridge's own window (off until turned on there). This file never sends MIDI itself.
//
// The code is kept in localStorage, not in the server settings: it belongs to one computer.

export const BRIDGE_URL = 'ws://127.0.0.1:8137';
export const TOKEN_KEY = 'woodshed.bridgeCode';
export const BAD_TOKEN = 4001;
export const REQUEST_TIMEOUT_MS = 5000;
const BASE_MS = 2000;
const CAP_MS = 30000;

const OFFLINE = { ok: false, code: 'bridge_offline', message: 'The GX-100 Bridge is not running on this computer.' };

/** The plain-words message for a refusal from the Bridge. */
export function bridgeError(code, detail) {
  switch (code) {
    case 'not_allowed':
      return 'Patch changes are switched off in the GX-100 Bridge. Turn them on in its window.';
    case 'no_pedal':
      return 'The GX-100 Bridge cannot find the pedal, so nothing was sent.';
    case 'busy':
      return 'The GX-100 is in use by something else, so nothing was sent.';
    case 'timeout':
      return 'The GX-100 Bridge did not answer in time.';
    default:
      return detail ? `The GX-100 reported a problem: ${detail}` : 'The patch change failed.';
  }
}

export function createBridge(deps = {}) {
  const Socket = () => deps.WebSocket || globalThis.WebSocket;
  const store = () => {
    try { return deps.storage || globalThis.localStorage || null; } catch { return null; }
  };
  const setT = deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT = deps.clearTimeout || ((t) => globalThis.clearTimeout(t));

  let socket = null;
  let retryTimer = null;
  let attempt = 0;
  let status = null; // the Bridge's last `status`; non-null means connected and accepted
  let refused = false; // the code was wrong: stop until a new one is given
  let wantsInput = false;
  let seq = 0;
  const pending = new Map();
  const changeListeners = new Set();
  const inputListeners = new Set();

  const code = () => (store()?.getItem(TOKEN_KEY) || '').trim();

  function emit(listeners, arg) {
    for (const cb of [...listeners]) {
      try { cb(arg); } catch (err) { console.error('bridge listener failed', err); }
    }
  }

  function state() {
    return {
      paired: code() !== '',
      connected: status !== null,
      refused,
      pedal: status?.pedal === true,
      memory: status?.memory ?? null,
      name: status?.name ?? null,
      allowed: status?.allowed === true,
      busy: status?.busy ?? null,
      takes: status?.takes ?? 0,
    };
  }

  function failPending() {
    for (const [id, p] of [...pending]) {
      pending.delete(id);
      clearT(p.timer);
      p.resolve(OFFLINE);
    }
  }

  function request(message) {
    if (!socket || status === null) return Promise.resolve(OFFLINE);
    const id = `b${++seq}`;
    return new Promise((resolve) => {
      const timer = setT(() => {
        if (pending.delete(id)) resolve({ ok: false, code: 'timeout', message: bridgeError('timeout') });
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      try {
        socket.send(JSON.stringify({ ...message, id }));
      } catch {
        pending.delete(id);
        clearT(timer);
        resolve(OFFLINE);
      }
    });
  }

  function onMessage(msg) {
    if (msg.type === 'status') {
      const first = status === null;
      status = msg;
      attempt = 0;
      if (first && wantsInput) request({ type: 'claim_input' });
      emit(changeListeners, state());
    } else if (msg.type === 'input') {
      emit(inputListeners, msg);
    } else if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearT(p.timer);
      if (msg.ok) p.resolve({ ok: true, data: msg });
      else {
        const c = msg.error?.code || 'pedal_error';
        p.resolve({ ok: false, code: c, message: bridgeError(c, msg.error?.message) });
      }
    }
  }

  function open() {
    const token = code();
    if (!token || refused || socket || !Socket()) return;
    let ws;
    try { ws = new (Socket())(BRIDGE_URL); } catch { retry(); return; }
    socket = ws;
    ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello', token })); };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (socket === ws && msg && typeof msg.type === 'string') onMessage(msg);
    };
    ws.onclose = (ev) => {
      if (socket !== ws) return;
      socket = null;
      status = null;
      failPending();
      if (ev && ev.code === BAD_TOKEN) refused = true;
      else retry();
      emit(changeListeners, state());
    };
  }

  function retry() {
    if (retryTimer !== null) return;
    const delay = Math.min(CAP_MS, BASE_MS * 2 ** Math.min(attempt, 8));
    attempt += 1;
    retryTimer = setT(() => { retryTimer = null; open(); }, delay);
  }

  function close() {
    if (retryTimer !== null) { clearT(retryTimer); retryTimer = null; }
    const ws = socket;
    socket = null;
    status = null;
    failPending();
    if (ws) ws.close();
  }

  return {
    state,
    /** Connect if this computer has a code; do nothing otherwise. */
    start: open,
    close,
    /** Store the code the Bridge's window shows, and connect with it. */
    pair(value) {
      close();
      store()?.setItem(TOKEN_KEY, String(value || '').trim());
      refused = false;
      attempt = 0;
      open();
      emit(changeListeners, state());
    },
    forget() {
      close();
      store()?.removeItem(TOKEN_KEY);
      refused = false;
      emit(changeListeners, state());
    },
    /** Try again now, e.g. when the tab comes back after the Bridge was started. */
    wake() {
      if (socket) return;
      if (retryTimer !== null) { clearT(retryTimer); retryTimer = null; }
      attempt = 0;
      open();
    },
    /** This tab wants the footswitch. The Bridge gives it to whoever claimed last. */
    claimInput() {
      wantsInput = true;
      if (status !== null) request({ type: 'claim_input' });
    },
    select(memory) { return request({ type: 'select', memory }); },
    async listPatches() {
      const out = await request({ type: 'list_patches' });
      return out.ok ? { ok: true, patches: out.data.patches || [] } : out;
    },
    /** The songs the Bridge recorded on this computer. */
    async listTakes() {
      const out = await request({ type: 'list_takes' });
      return out.ok ? { ok: true, takes: out.data.takes || [] } : out;
    },
    /** One of them as a WAV Blob, fetched in pieces. */
    async getTake(take, onProgress) {
      const parts = [];
      let offset = 0;
      let total = 1;
      while (offset < total) {
        const out = await request({ type: 'get_take', take, offset });
        if (!out.ok) return out;
        const bytes = Uint8Array.from(atob(out.data.data), (c) => c.charCodeAt(0));
        total = out.data.total;
        if (!bytes.length) return { ok: false, code: 'short', message: 'The recording could not be read whole.' };
        parts.push(bytes);
        offset += bytes.length;
        onProgress?.(offset, total);
      }
      return { ok: true, blob: new Blob(parts, { type: 'audio/wav' }) };
    },
    deleteTake(take) { return request({ type: 'delete_take', take }); },
    onChange(cb) { changeListeners.add(cb); return () => changeListeners.delete(cb); },
    onInput(cb) { inputListeners.add(cb); return () => inputListeners.delete(cb); },
  };
}

const bridge = createBridge();
export default bridge;
