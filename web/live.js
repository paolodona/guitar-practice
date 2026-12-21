// web/live.js — the live-hub client (docs/09 section 6.4, task 3.5).
//
// One WebSocket to /api/v1/live (the session cookie authenticates it). It carries
// `setlist_changed` events (`onSetlistChanged(cb)` calls `cb({setlist_id, version, kind,
// actor_display_name, summary})` for each one) and, since task 5.5, the device relay:
//   S->B `agent`        {online, devices:[...]}  sent FIRST on every connect, and on change
//   S->B `input`        a raw pedal event, only to the tab that last claimed input
//   S->B `agent_result` / `agent_progress` / `patch_current`
//   B->S `claim_input`, `agent_cmd`, `ping`      via `send(obj)`
// `on(type, cb)` subscribes to any message type (and returns an unsubscribe); a type nobody
// subscribed to is dropped, so a newer server can add messages without breaking this client.
// `onStatus(cb)` hears 'open' and 'closed'. While the socket is open a `ping` goes out every
// 20 s (docs/09 6.4) so a proxy's idle timeout never closes a socket that is only listening.
//
// A dropped socket reconnects with exponential backoff (1 s doubling to a 30 s cap, a
// little jitter), reset by a successful open. Events published while the socket was down
// are gone, so every *re*connect calls the `onReconnect` listeners: refetch what you show.
// Close code 1008 means the server refused or ended the session (signed out, revoked, bad
// origin); retrying would just be refused again, so the client stops.
//
// The WebSocket, location, timers and random source are injectable (`createLive`), which
// is what web/tests/test_live_client.mjs relies on; the default instance uses the globals.

export const LIVE_PATH = '/api/v1/live';
const BASE_MS = 1000;
const CAP_MS = 30000;
const POLICY_VIOLATION = 1008;
export const HEARTBEAT_MS = 20000;

export function backoffMs(attempt, random = Math.random) {
  const base = Math.min(CAP_MS, BASE_MS * 2 ** Math.min(attempt, 16));
  return Math.min(CAP_MS * 1.25, base * (1 + 0.25 * random()));
}

export function createLive(deps = {}) {
  const env = () => ({
    WebSocket: deps.WebSocket || globalThis.WebSocket,
    location: deps.location || globalThis.location,
    setTimeout: deps.setTimeout || globalThis.setTimeout.bind(globalThis),
    clearTimeout: deps.clearTimeout || globalThis.clearTimeout.bind(globalThis),
    random: deps.random || Math.random,
    setInterval: deps.setInterval || globalThis.setInterval.bind(globalThis),
    clearInterval: deps.clearInterval || globalThis.clearInterval.bind(globalThis),
  });
  const changed = new Set();
  const typed = new Map(); // message type -> Set<cb>
  const statusListeners = new Set();
  let heartbeat = null;
  let isUp = false; // true between this socket's open and its close
  const reconnected = new Set();
  let socket = null;
  let timer = null;
  let attempt = 0;
  let wanted = false;
  let everOpened = false;

  function emit(listeners, arg) {
    for (const cb of [...listeners]) {
      try { cb(arg); } catch (err) { console.error('live listener failed', err); }
    }
  }

  function stopHeartbeat() {
    if (heartbeat !== null) { env().clearInterval(heartbeat); heartbeat = null; }
  }

  function send(obj) {
    if (!socket || !isUp) return false;
    try { socket.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function open() {
    const e = env();
    const scheme = e.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new e.WebSocket(`${scheme}//${e.location.host}${LIVE_PATH}`);
    socket = ws;
    ws.onopen = () => {
      const again = everOpened;
      everOpened = true;
      isUp = true;
      attempt = 0;
      stopHeartbeat();
      heartbeat = env().setInterval(() => { send({ type: 'ping' }); }, HEARTBEAT_MS);
      emit(statusListeners, 'open');
      if (again) emit(reconnected);
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'setlist_changed') emit(changed, msg);
      const subs = typed.get(msg.type);
      if (subs) emit(subs, msg);
    };
    ws.onclose = (ev) => {
      if (socket !== ws) return; // an old socket, or one we closed ourselves
      socket = null;
      isUp = false;
      stopHeartbeat();
      emit(statusListeners, 'closed');
      if (!wanted || (ev && ev.code === POLICY_VIOLATION)) return;
      const e2 = env();
      timer = e2.setTimeout(() => {
        timer = null;
        if (wanted && !socket) open();
      }, backoffMs(attempt, e2.random));
      attempt += 1;
    };
  }

  return {
    connect() {
      wanted = true;
      if (!socket && timer === null) open();
    },
    close() {
      wanted = false;
      if (timer !== null) { env().clearTimeout(timer); timer = null; }
      const ws = socket;
      const wasUp = isUp;
      socket = null;
      isUp = false;
      stopHeartbeat();
      if (ws) ws.close();
      if (wasUp) emit(statusListeners, 'closed');
    },
    send,
    isOpen() { return socket !== null && isUp; },
    on(type, cb) {
      let set = typed.get(type);
      if (!set) { set = new Set(); typed.set(type, set); }
      set.add(cb);
      return () => set.delete(cb);
    },
    onStatus(cb) {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    onSetlistChanged(cb) {
      changed.add(cb);
      return () => changed.delete(cb);
    },
    onReconnect(cb) {
      reconnected.add(cb);
      return () => reconnected.delete(cb);
    },
  };
}

const live = createLive();
export const connect = live.connect;
export const close = live.close;
export const onSetlistChanged = live.onSetlistChanged;
export const onReconnect = live.onReconnect;
export const send = live.send;
export const on = live.on;
export const onStatus = live.onStatus;
export const isOpen = live.isOpen;
export default live;
