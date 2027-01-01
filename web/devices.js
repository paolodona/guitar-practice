// web/devices.js — the browser's device layer (docs/09 sections 6.4-6.6, task 5.5).
//
// The GX-100 Bridge (bridge.js) comes first: once this computer is paired with it and it is
// running, patches and the footswitch go through it, and the two routes below are ignored for
// the pedal. Without it, everything here behaves as before.
//
// Two ways a foot controller can reach this page, and exactly one is ever listening:
//
//   * the AGENT: a small program on the player's own computer that talks to the pedal and
//     relays raw `input` events through the server to the one tab that last claimed them;
//   * WEB MIDI: the browser reading the pedal itself (midi.js), the pre-agent path.
//
// When an agent device with `footswitch` is online the browser does NOT open Web MIDI input,
// so a single press cannot arrive twice. With no such agent it falls back to Web MIDI, which
// is opened only after the first `agent` frame (or a short wait with no socket) so the page
// never starts listening on both while it is still finding out.
//
// ---- one action table ----
// A relayed `input` is mapped through the SAME table keyboard and Web MIDI use: midi.js's
// `resolveCcMap(settings.midi.map)` over actions.js's ACTIONS, a CC value >= 64 is a press,
// 150 ms debounce per action, `dispatch(name, 'midi')`. The agent never says what a footswitch
// means and this file never decides it a second way.
//
// ---- the Program Change rule, two keys (docs/09 6.5) ----
// A patch is sent only through `agent_cmd select_patch`, and only when the device's
// `send_program_changes` (Settings -> Devices) is on. The agent's own local switch
// (`practice-agent allow-pc <driver> on`) is the second key. The server and the agent both
// refuse on their own; this file checks what it already knows so it does not send into a
// refusal, and says in plain words WHICH key is missing when either refuses.
//
// ---- what is shown ----
// `uiGates(caps)` is the one answer to "may this feature be on screen at all". With no agent
// and no Web MIDI nothing device-related is drawn: hidden, never greyed out. The patch lane
// and "Read names from pedal" need a device that reports `patches`.
//
// Everything outside is injectable (`createDevices`) so web/tests/test_devices_gating.mjs
// drives it with no socket, no MIDI and no clock. The default instance uses the real ones.

import { dispatch as realDispatch } from './actions.js';
import { api } from './api.js';
import * as realLive from './live.js';
import * as realMidi from './midi.js';
import realBridge from './bridge.js';

export const PRESS_THRESHOLD = 64;
export const DEBOUNCE_MS = 150;
/** How long to wait for the first `agent` frame before deciding there is no agent. */
export const SETTLE_MS = 2000;
export const COMMAND_TIMEOUT_MS = 20000;
export const SYNC_TIMEOUT_MS = 5 * 60 * 1000;

const NO_CAPS = Object.freeze({
  devices: false, footswitch: false, patches: false, capture: false, agent: false, webMidi: false,
});

/** Which device features may be drawn. Hidden, not disabled: false means "do not render it". */
export function uiGates(caps) {
  const c = caps || NO_CAPS;
  return {
    footLegend: c.devices === true,
    patchLane: c.patches === true,
    readNames: c.patches === true,
    capture: c.capture === true,
  };
}

/** `GET /auth/me` still says `devices: false` for everyone (the server does not know about the
 * browser's own Web MIDI permission), so the client ORs in what it found out itself. */
export function mergeCapabilities(serverCaps, deviceCaps) {
  const base = { ...(serverCaps || {}) };
  if (deviceCaps && deviceCaps.devices === true) base.devices = true; // only ever turns it ON
  return base;
}

/** The plain-words message for a refused or failed command. `device` may be null. */
export function describeError(code, device, detail) {
  const name = (device && device.name) || 'this device';
  const driver = (device && device.driver) || '<driver>';
  switch (code) {
    case 'pc_disabled':
      return `Program Changes are switched off for ${name}. Turn on “Send Program Changes” `
        + 'for it in Settings → Devices. (Two switches must both be on: that one, and the one on '
        + 'the computer the agent runs on.)';
    case 'pc_disabled_locally':
      return `The agent on your computer is not allowing Program Changes for ${name}. `
        + `On that computer run “practice-agent allow-pc ${driver} on”. `
        + '(Two switches must both be on: that one, and “Send Program Changes” in Settings → Devices.)';
    case 'agent_offline':
      return 'No agent is connected right now, so nothing was sent.';
    case 'no_device':
      return `${name} is not connected right now, so nothing was sent.`;
    case 'timeout':
      return `${name} did not answer in time.`;
    case 'bad_request':
      return 'The request was not understood.';
    case 'driver_error':
      return `${name} reported a problem${detail ? `: ${detail}` : ''}.`;
    default:
      return detail || 'The device command failed.';
  }
}

/** The agent's patch list as {id, name, index?}[]: tolerates a bare list or {patches: [...]}. */
export function normalizePatches(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.patches) ? data.patches : []);
  return list
    .filter((p) => p && typeof p.id === 'string')
    .map((p) => ({ id: p.id, name: p.name || '', index: p.index ?? null }));
}

export function createDevices(deps = {}) {
  const live = deps.live || realLive;
  const midi = deps.midi || realMidi;
  const bridge = deps.bridge || null;
  const getJson = deps.get || ((path) => api(path));
  const dispatch = deps.dispatch || realDispatch;
  const now = deps.now || (() => globalThis.performance.now());
  const win = deps.win || (typeof window !== 'undefined' ? window : null);
  const doc = deps.doc || (typeof document !== 'undefined' ? document : null);
  const setT = deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT = deps.clearTimeout || ((t) => globalThis.clearTimeout(t));
  const settleMs = deps.settleMs ?? SETTLE_MS;

  let started = false;
  let socketOpen = false;
  let agent = { online: false, devices: [] };
  let settled = false; // the first agent frame arrived, or we gave up waiting for one
  let settleTimer = null;
  let webMidi = false; // Web MIDI was granted
  let detachMidi = null; // set while Web MIDI input is open
  let attaching = false; // an attach() is awaiting the MIDI permission
  let ccMap = null; // resolved lazily: midi.js and app.js import each other, so not at load time
  const defaultMap = () => midi.resolveCcMap(undefined);
  let settings = null;
  let claims = 0; // how many mounted screens want pedal input
  let lastNotice = null;
  let reqSeq = 0;
  const pending = new Map(); // req_id -> {resolve, timer, onProgress, device}
  const lastFiredAt = new Map(); // action -> now()
  const listeners = new Set();
  const noticeListeners = new Set();
  const offs = [];

  // ---- derived state --------------------------------------------------------------------

  function liveDevices() {
    if (!(agent.online && socketOpen)) return [];
    return (agent.devices || []).filter((d) => d && d.online !== false);
  }
  const hasCap = (d, cap) => Array.isArray(d.capabilities) && d.capabilities.includes(cap);
  const bridgeState = () => (bridge ? bridge.state() : { connected: false, pedal: false });
  const bridgeConnected = () => bridgeState().connected;
  const bridgePedal = () => bridgeState().connected && bridgeState().pedal;

  function capabilities() {
    const devs = liveDevices();
    const agentOnline = agent.online && socketOpen;
    const viaBridge = bridgePedal();
    return {
      devices: agentOnline || webMidi || viaBridge,
      footswitch: viaBridge || devs.some((d) => hasCap(d, 'footswitch')),
      patches: viaBridge || devs.some((d) => hasCap(d, 'patches')),
      bridge: viaBridge,
      capture: devs.some((d) => hasCap(d, 'capture')),
      agent: agentOnline,
      webMidi,
    };
  }

  /** The device `select_patch` / `list_patches` go to: the first online one that reports `patches`. */
  function patchDevice() {
    return liveDevices().find((d) => hasCap(d, 'patches')) || null;
  }

  function changed() {
    for (const cb of [...listeners]) {
      try { cb(capabilities()); } catch (err) { console.error('devices listener failed', err); }
    }
  }

  // ---- Web MIDI vs agent ----------------------------------------------------------------

  function wantWebMidi() {
    return started && settled && !capabilities().footswitch;
  }

  function reconcileMidi() {
    const want = wantWebMidi();
    if (want && !detachMidi && !attaching) {
      attaching = true;
      Promise.resolve()
        .then(() => midi.attach())
        .then((detach) => {
          attaching = false;
          // The world moved while the MIDI permission was pending (an agent footswitch came
          // online, or we were stopped): do not leave Web MIDI listening beside it.
          if (wantWebMidi()) detachMidi = detach; else detach();
          const granted = !!midi.hasAccess();
          if (granted !== webMidi) { webMidi = granted; changed(); }
        })
        .catch((err) => {
          attaching = false;
          console.warn(`devices.js: Web MIDI attach failed (${err && err.message})`);
        });
    } else if (!want && detachMidi) {
      const d = detachMidi;
      detachMidi = null;
      try { d(); } catch { /* already detached */ }
    }
  }

  function settle() {
    if (settled) return;
    settled = true;
    if (settleTimer !== null) { clearT(settleTimer); settleTimer = null; }
  }

  // ---- messages from the socket ---------------------------------------------------------

  function onAgent(msg) {
    agent = {
      online: msg.online === true,
      devices: Array.isArray(msg.devices) ? msg.devices : [],
    };
    lastNotice = null; // the picture changed: a repeat refusal is news again
    settle();
    reconcileMidi();
    changed();
  }

  function onStatus(status) {
    socketOpen = status === 'open';
    if (!socketOpen) agent = { online: false, devices: [] }; // stale until the next `agent` frame
    if (socketOpen) {
      if (claims > 0) sendClaim();
    } else {
      // The relay is down: no press can arrive through it, and the next connect brings a fresh
      // `agent` frame. Fall back to Web MIDI meanwhile and fail whatever was in flight.
      failAllPending('agent_offline');
      settle();
      reconcileMidi();
    }
    changed();
  }

  function onRelayedInput(msg) {
    // The Bridge hears the same foot: never let one press arrive twice.
    if (!bridgePedal()) onInput(msg);
  }

  function onBridge() {
    lastNotice = null;
    if (bridgePedal()) settle();
    reconcileMidi();
    changed();
  }

  function onInput(msg) {
    // Only a tab whose screen asked for the pedal acts. The server already relays to the last
    // claimant only; this keeps a tab that has since moved to another screen from reacting.
    if (claims <= 0) return;
    if (!msg || msg.kind !== 'cc') return;
    if (!(msg.value >= PRESS_THRESHOLD)) return; // the release half of a switch that sends both
    const name = (ccMap || (ccMap = defaultMap()))[msg.number];
    if (!name) return;
    const t = now();
    const last = lastFiredAt.get(name) ?? -Infinity;
    if (t - last < DEBOUNCE_MS) return;
    lastFiredAt.set(name, t);
    dispatch(name, 'midi');
  }

  function onResult(msg) {
    const p = pending.get(msg.req_id);
    if (!p) return;
    pending.delete(msg.req_id);
    clearT(p.timer);
    if (msg.ok) {
      lastNotice = null;
      p.resolve({ ok: true, data: msg.data ?? null });
      return;
    }
    const code = (msg.error && msg.error.code) || 'driver_error';
    const message = describeError(code, p.device, msg.error && msg.error.message);
    if (p.notify) emitNotice({ code, message });
    p.resolve({ ok: false, code, message });
  }

  function onProgress(msg) {
    const p = pending.get(msg.req_id);
    if (p && p.onProgress) p.onProgress({ done: msg.done, total: msg.total });
  }

  function failAllPending(code) {
    for (const [id, p] of [...pending]) {
      pending.delete(id);
      clearT(p.timer);
      p.resolve({ ok: false, code, message: describeError(code, p.device) });
    }
  }

  function emitNotice(notice) {
    if (lastNotice === notice.message) return; // same refusal on every section change is noise
    lastNotice = notice.message;
    for (const cb of [...noticeListeners]) {
      try { cb(notice); } catch (err) { console.error('devices notice listener failed', err); }
    }
  }

  // ---- claiming input -------------------------------------------------------------------

  function sendClaim() {
    return live.send({ type: 'claim_input' });
  }

  function reclaim() {
    if (claims > 0) { sendClaim(); bridge?.claimInput(); }
    bridge?.wake();
  }

  function onVisibility() {
    if (!doc || doc.visibilityState === 'visible') reclaim();
  }

  /**
   * A screen that wants the pedal calls this on mount; the returned function releases it on
   * unmount. The claim is re-sent whenever the socket (re)opens and whenever the tab regains
   * focus, because the server hands relayed input to whichever tab claimed LAST.
   */
  function claimInput() {
    claims += 1;
    sendClaim();
    bridge?.claimInput();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      claims = Math.max(0, claims - 1);
    };
  }

  // ---- commands to the agent ------------------------------------------------------------

  function command(op, args, { device, timeoutMs = COMMAND_TIMEOUT_MS, onProgress: prog, notify = false } = {}) {
    const dev = device || patchDevice();
    if (!dev) return Promise.resolve({ ok: false, code: 'no_device', message: describeError('no_device', null) });
    const req_id = `w${++reqSeq}`;
    return new Promise((resolve) => {
      const timer = setT(() => {
        if (!pending.delete(req_id)) return;
        resolve({ ok: false, code: 'timeout', message: describeError('timeout', dev) });
      }, timeoutMs);
      pending.set(req_id, { resolve, timer, onProgress: prog, device: dev, notify });
      const sent = live.send({ type: 'agent_cmd', req_id, device_id: dev.device_id, op, args: args || {} });
      if (!sent) {
        pending.delete(req_id);
        clearT(timer);
        resolve({ ok: false, code: 'agent_offline', message: describeError('agent_offline', dev) });
      }
    });
  }

  /**
   * Select a patch on the device that reports `patches`. Resolves (never rejects):
   * `{ok:true}`, `{ok:false, code:'no_patch_device'}` when there is nothing to send to (silent),
   * or `{ok:false, code, message}` with the refusal in plain words, also published to
   * `onNotice` listeners (once per distinct message).
   */
  async function sendPatch(patchId) {
    // Connected to the Bridge: it is the only route, whatever it answers.
    if (bridgeConnected()) {
      const out = await bridge.select(patchId);
      if (out.ok) { lastNotice = null; return { ok: true, data: null }; }
      emitNotice({ code: out.code, message: out.message });
      return out;
    }
    const dev = patchDevice();
    if (!dev) return { ok: false, code: 'no_patch_device' };
    // Key 1 (the server toggle) and key 2 (the agent's local switch), as last reported.
    // The server and the agent each refuse on their own; this only avoids a pointless round trip.
    if (!dev.send_program_changes) {
      const message = describeError('pc_disabled', dev);
      emitNotice({ code: 'pc_disabled', message });
      return { ok: false, code: 'pc_disabled', message };
    }
    if (dev.pc_allowed_locally === false) {
      const message = describeError('pc_disabled_locally', dev);
      emitNotice({ code: 'pc_disabled_locally', message });
      return { ok: false, code: 'pc_disabled_locally', message };
    }
    return command('select_patch', { patch_id: patchId }, { device: dev, notify: true });
  }

  async function listPatches() {
    if (bridgeConnected()) {
      const out = await bridge.listPatches();
      if (!out.ok) return out;
      return { ok: true, patches: normalizePatches(out.patches.map((p) => ({ id: p.memory, name: p.name }))) };
    }
    const out = await command('list_patches', {}, { notify: false });
    return out.ok ? { ok: true, patches: normalizePatches(out.data) } : out;
  }

  /** Read every patch name off the device. The caller must have confirmed with the person first. */
  function syncPatches(onProgress) {
    return command('sync_patches', {}, { timeoutMs: SYNC_TIMEOUT_MS, onProgress });
  }

  // ---- settings -------------------------------------------------------------------------

  async function loadSettings() {
    try {
      settings = await getJson('/me/settings');
      ccMap = midi.resolveCcMap(settings && settings.midi && settings.midi.map);
    } catch (err) {
      // A bad map or an unreachable server: the artboard's own CC defaults still work.
      console.warn(`devices.js: using the default CC map (${err && err.message})`);
      ccMap = defaultMap();
    }
    return settings;
  }

  // ---- lifecycle ------------------------------------------------------------------------

  function start() {
    if (started) return;
    started = true;
    offs.push(live.on('agent', onAgent));
    offs.push(live.on('input', onRelayedInput));
    if (bridge) {
      offs.push(bridge.onChange(onBridge));
      offs.push(bridge.onInput(onInput));
      bridge.start();
    }
    offs.push(live.on('agent_result', onResult));
    offs.push(live.on('agent_progress', onProgress));
    offs.push(live.onStatus(onStatus));
    if (win && win.addEventListener) {
      win.addEventListener('focus', reclaim);
    }
    if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', onVisibility);
    socketOpen = !!(live.isOpen && live.isOpen());
    loadSettings();
    // No socket (or a silent one) must not leave the page without a pedal for good.
    settleTimer = setT(() => { settleTimer = null; settle(); reconcileMidi(); }, settleMs);
  }

  function stop() {
    started = false;
    for (const off of offs.splice(0)) off();
    if (win && win.removeEventListener) win.removeEventListener('focus', reclaim);
    if (doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', onVisibility);
    if (settleTimer !== null) { clearT(settleTimer); settleTimer = null; }
    failAllPending('agent_offline');
    bridge?.close();
    reconcileMidi();
  }

  return {
    start,
    stop,
    capabilities,
    gates: () => uiGates(capabilities()),
    patchDevice,
    bridgeConnected,
    agentDevices: () => liveDevices(),
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    onNotice(cb) { noticeListeners.add(cb); return () => noticeListeners.delete(cb); },
    lastNotice: () => lastNotice,
    claimInput,
    sendPatch,
    listPatches,
    syncPatches,
    loadSettings,
    settings: () => settings,
  };
}

// The page's one instance. app.js starts it; screens import the helpers below.
const devices = createDevices({ bridge: realBridge });
export const start = devices.start;
export const stop = devices.stop;
export const capabilities = devices.capabilities;
export const gates = devices.gates;
export const patchDevice = devices.patchDevice;
export const bridgeConnected = devices.bridgeConnected;
export const agentDevices = devices.agentDevices;
export const onChange = devices.onChange;
export const onNotice = devices.onNotice;
export const claimInput = devices.claimInput;
export const sendPatch = devices.sendPatch;
export const listPatches = devices.listPatches;
export const syncPatches = devices.syncPatches;
export default devices;
