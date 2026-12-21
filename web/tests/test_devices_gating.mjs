// web/tests/test_devices_gating.mjs — docs/09 task 5.5: web/devices.js, the browser device layer.
// Plain node script. The live socket, Web MIDI, settings fetch, clock and timers are all fakes,
// so nothing here opens a socket, touches MIDI or sleeps.
//
// What is pinned: hidden-not-disabled gating, the patch lane needing a `patches` device, Web MIDI
// never open beside an online agent footswitch, only the claiming tab acting, the CC >= 64 and
// 150 ms rules through the shared action table, and the two-key Program Change messages.

import assert from 'node:assert/strict';
import { ACTIONS, on as onAction } from '../actions.js';
import { resolveCcMap } from '../midi.js';
import {
  createDevices, uiGates, mergeCapabilities, describeError, normalizePatches,
  DEBOUNCE_MS, SETTLE_MS,
} from '../devices.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try { await fn(); console.log(`ok - ${name}`); } catch (err) {
      console.error(`FAIL - ${name}`); console.error(err); process.exitCode = 1;
    }
  });
}
const tick = () => new Promise((r) => setImmediate(r));

// ---- fakes ---------------------------------------------------------------------------------

const PEDAL = { id: 'dev1', device_id: 'gx-1', driver: 'gx100', name: 'GX-100', online: true,
  capabilities: ['patches', 'footswitch'], send_program_changes: false, pc_allowed_locally: false };
const FOOT_ONLY = { ...PEDAL, id: 'dev2', device_id: 'fs-1', driver: 'footswitch', name: 'Footswitch',
  capabilities: ['footswitch'] };
const PATCH_ONLY = { ...PEDAL, id: 'dev3', capabilities: ['patches'] };

function rig({ settings = { midi: { map: {} } }, access = true, attachDelay = false } = {}) {
  const handlers = new Map();
  const statusCbs = new Set();
  const live = {
    open: false,
    sent: [],
    on(type, cb) { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type).add(cb); return () => handlers.get(type).delete(cb); },
    onStatus(cb) { statusCbs.add(cb); return () => statusCbs.delete(cb); },
    send(obj) { if (!live.open) return false; live.sent.push(obj); return true; },
    isOpen() { return live.open; },
    // test drivers
    say(obj) { for (const cb of [...(handlers.get(obj.type) || [])]) cb(obj); },
    setOpen(v) { live.open = v; for (const cb of [...statusCbs]) cb(v ? 'open' : 'closed'); },
  };
  const midi = {
    attaches: 0, detaches: 0, granted: false, release: null,
    resolveCcMap,
    hasAccess() { return midi.granted; },
    attach() {
      midi.attaches += 1;
      const done = () => { midi.granted = access; return () => { midi.detaches += 1; }; };
      if (attachDelay) return new Promise((resolve) => { midi.release = () => resolve(done()); });
      return Promise.resolve(done());
    },
  };
  const clock = { t: 1000 };
  const timers = [];
  const winListeners = {};
  const win = {
    addEventListener(type, fn) { winListeners[type] = fn; },
    removeEventListener(type) { delete winListeners[type]; },
  };
  const fired = [];
  const dispatch = (name, source) => fired.push([name, source]);
  const getJson = async (path) => { assert.equal(path, '/me/settings'); return settings; };
  const d = createDevices({
    live, midi, get: getJson, dispatch, win, doc: null,
    now: () => clock.t,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { t.cleared = true; },
  });
  const settle = () => timers.filter((t) => !t.cleared && t.ms === SETTLE_MS).forEach((t) => { t.cleared = true; t.fn(); });
  return { d, live, midi, clock, timers, win, winListeners, fired, settle };
}

// An agent frame, as the server sends it on connect and on every change.
const agentFrame = (online, devices = []) => ({ type: 'agent', online, devices });

// ---- gating: hidden, not disabled ----------------------------------------------------------

test('with no agent and no Web MIDI every device feature is hidden', async () => {
  const r = rig({ access: false });
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, []));
  await tick();
  const caps = r.d.capabilities();
  assert.equal(caps.devices, false);
  assert.deepEqual(r.d.gates(), { footLegend: false, patchLane: false, readNames: false, capture: false });
});

test('uiGates answers false for anything missing — never a "disabled" third state', () => {
  assert.deepEqual(uiGates(undefined), { footLegend: false, patchLane: false, readNames: false, capture: false });
  assert.deepEqual(uiGates({}), { footLegend: false, patchLane: false, readNames: false, capture: false });
  for (const v of Object.values(uiGates({ devices: true }))) assert.equal(typeof v, 'boolean');
});

test('Web MIDI alone shows the foot legend but not the patch lane or "Read names"', async () => {
  const r = rig({ access: true });
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, []));
  await tick();
  assert.equal(r.midi.attaches, 1);
  assert.deepEqual(r.d.gates(), { footLegend: true, patchLane: false, readNames: false, capture: false });
});

test('an agent that only has a footswitch: foot legend yes, patch lane no', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [FOOT_ONLY]));
  assert.equal(r.d.gates().footLegend, true);
  assert.equal(r.d.gates().patchLane, false);
  assert.equal(r.d.gates().readNames, false);
});

test('the patch lane and "Read names from pedal" appear only when some device reports `patches`', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [FOOT_ONLY]));
  assert.equal(r.d.gates().patchLane, false);
  r.live.say(agentFrame(true, [FOOT_ONLY, PATCH_ONLY]));
  assert.equal(r.d.gates().patchLane, true);
  assert.equal(r.d.gates().readNames, true);
  r.live.say(agentFrame(false, []));
  assert.equal(r.d.gates().patchLane, false);
});

test('an agent frame with online:false but stale devices lists nothing', () => {
  const r = rig({ access: false });
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, [PEDAL]));
  assert.equal(r.d.capabilities().patches, false);
  assert.equal(r.d.capabilities().devices, false);
});

test('a dropped socket forgets the agent: the relay is down, so nothing is "online"', () => {
  const r = rig({ access: false });
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [PEDAL]));
  assert.equal(r.d.capabilities().patches, true);
  r.live.setOpen(false);
  assert.equal(r.d.capabilities().patches, false);
  assert.equal(r.d.capabilities().devices, false);
});

test('mergeCapabilities ORs the client\'s own finding into /auth/me\'s always-false devices', () => {
  const server = { devices: false, capture: false, library_scan: false, spotify_import: false };
  assert.equal(mergeCapabilities(server, { devices: true }).devices, true);
  assert.equal(mergeCapabilities(server, { devices: false }).devices, false);
  assert.equal(mergeCapabilities(server, undefined).devices, false);
  assert.equal(mergeCapabilities({ ...server, devices: true }, { devices: false }).devices, true);
  assert.equal(mergeCapabilities(server, { devices: true }).capture, false); // nothing else touched
});

test('onChange fires when the picture changes and returns an unsubscribe', () => {
  const r = rig({ access: false });
  const seen = [];
  const off = r.d.onChange((c) => seen.push(c.patches));
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [PEDAL]));
  off();
  r.live.say(agentFrame(false, []));
  assert.equal(seen.at(-1), true);
});

// ---- Web MIDI is never open beside an agent footswitch -------------------------------------

test('Web MIDI is not opened while an agent footswitch is online', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [PEDAL]));
  await tick();
  assert.equal(r.midi.attaches, 0);
  r.settle(); // even once the wait is over
  await tick();
  assert.equal(r.midi.attaches, 0);
});

test('Web MIDI waits for the first agent frame instead of opening at once', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  await tick();
  assert.equal(r.midi.attaches, 0);
  r.live.say(agentFrame(false, []));
  await tick();
  assert.equal(r.midi.attaches, 1);
});

test('no agent frame at all: after the settle wait it falls back to Web MIDI', async () => {
  const r = rig();
  r.d.start();
  await tick();
  assert.equal(r.midi.attaches, 0);
  r.settle();
  await tick();
  assert.equal(r.midi.attaches, 1);
});

test('an agent with only patches (no footswitch) does not stop Web MIDI input', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [PATCH_ONLY]));
  await tick();
  assert.equal(r.midi.attaches, 1);
});

test('an agent footswitch coming online later closes Web MIDI; it going away reopens it', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, []));
  await tick();
  assert.equal(r.midi.attaches, 1);
  r.live.say(agentFrame(true, [FOOT_ONLY]));
  assert.equal(r.midi.detaches, 1);
  r.live.say(agentFrame(false, []));
  await tick();
  assert.equal(r.midi.attaches, 2);
});

test('losing the socket while an agent footswitch was the input falls back to Web MIDI', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [FOOT_ONLY]));
  await tick();
  assert.equal(r.midi.attaches, 0);
  r.live.setOpen(false);
  await tick();
  assert.equal(r.midi.attaches, 1);
});

test('an attach that is still waiting for the permission when an agent footswitch arrives is closed on arrival', async () => {
  const r = rig({ attachDelay: true });
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, []));
  await tick();
  assert.equal(r.midi.attaches, 1);
  r.live.say(agentFrame(true, [FOOT_ONLY])); // before requestMIDIAccess answered
  r.midi.release();
  await tick();
  assert.equal(r.midi.detaches, 1, 'the late attach must not stay listening');
});

test('stop() detaches Web MIDI', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(false, []));
  await tick();
  r.d.stop();
  assert.equal(r.midi.detaches, 1);
});

// ---- claiming input: only the claiming tab acts --------------------------------------------

test('nothing is claimed until a screen asks; claiming sends claim_input', () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  assert.deepEqual(r.live.sent, []);
  r.d.claimInput();
  assert.deepEqual(r.live.sent, [{ type: 'claim_input' }]);
});

test('a claim made before the socket is open is sent when it opens, and again after a reconnect', () => {
  const r = rig();
  r.d.start();
  r.d.claimInput();
  assert.deepEqual(r.live.sent, []);
  r.live.setOpen(true);
  assert.equal(r.live.sent.length, 1);
  r.live.setOpen(false);
  r.live.setOpen(true);
  assert.equal(r.live.sent.length, 2);
});

test('regaining focus claims again; after release it does not', () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  const release = r.d.claimInput();
  r.winListeners.focus();
  assert.equal(r.live.sent.length, 2);
  release();
  r.winListeners.focus();
  assert.equal(r.live.sent.length, 2);
});

test('a tab that has not claimed ignores a relayed input; the one that has acts', () => {
  const a = rig(); // this tab never claimed
  const b = rig(); // this tab did
  for (const r of [a, b]) { r.d.start(); r.live.setOpen(true); }
  b.d.claimInput();
  const press = { type: 'input', device_id: 'gx-1', kind: 'cc', channel: 0, number: 80, value: 127, at_ms: 1 };
  a.live.say(press);
  b.live.say(press);
  assert.deepEqual(a.fired, []);
  assert.deepEqual(b.fired, [['play_pause', 'midi']]);
});

test('after release() a screen no longer acts on a late input', () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  const release = r.d.claimInput();
  release();
  r.live.say({ type: 'input', kind: 'cc', number: 80, value: 127 });
  assert.deepEqual(r.fired, []);
});

// ---- input -> the one action table ---------------------------------------------------------

function claimed(opts) {
  const r = rig(opts);
  r.d.start();
  r.live.setOpen(true);
  r.d.claimInput();
  return r;
}
const cc = (number, value) => ({ type: 'input', device_id: 'gx-1', kind: 'cc', channel: 0, number, value, at_ms: 0 });

test('the six pedal CCs map through actions.js, each to its own action, with source \'midi\'', async () => {
  const r = claimed();
  await r.d.loadSettings();
  const want = Object.entries(ACTIONS).filter(([, s]) => s.cc != null);
  assert.equal(want.length, 6);
  for (const [name, spec] of want) {
    r.clock.t += 1000;
    r.live.say(cc(spec.cc, 127));
    assert.deepEqual(r.fired.at(-1), [name, 'midi']);
  }
});

test('a real dispatch reaches a subscriber of the shared action table (no second table)', async () => {
  const seen = [];
  const off = onAction('speed_up', (src) => seen.push(src));
  const handlers = new Map();
  const live = {
    open: true, on(t, cb) { handlers.set(t, cb); return () => {}; }, onStatus() { return () => {}; },
    send() { return true; }, isOpen() { return true; },
  };
  const d = createDevices({
    live, midi: { resolveCcMap, attach: async () => () => {}, hasAccess: () => false },
    get: async () => ({ midi: { map: {} } }), win: null, doc: null, now: () => 5000,
    setTimeout: () => 0, clearTimeout() {},
  }); // default dispatch = actions.js's
  d.start();
  d.claimInput();
  handlers.get('input')(cc(83, 127));
  off();
  assert.deepEqual(seen, ['midi']);
});

test('CC >= 64 is a press; 63 and 0 (the release half) fire nothing', () => {
  const r = claimed();
  r.live.say(cc(80, 0));
  r.live.say(cc(80, 63));
  assert.deepEqual(r.fired, []);
  r.live.say(cc(80, 64));
  assert.equal(r.fired.length, 1);
});

test('only a cc input counts: a pc or note, and an unmapped cc, are ignored', () => {
  const r = claimed();
  r.live.say({ type: 'input', kind: 'pc', channel: 0, number: 80, value: 127 });
  r.live.say({ type: 'input', kind: 'note', channel: 0, number: 80, value: 127 });
  r.live.say(cc(1, 127));
  assert.deepEqual(r.fired, []);
});

test('150 ms debounce per action: inside the window once, after it again', () => {
  const r = claimed();
  r.live.say(cc(80, 127));
  r.clock.t += DEBOUNCE_MS - 1;
  r.live.say(cc(80, 127));
  assert.equal(r.fired.length, 1);
  r.clock.t += 1;
  r.live.say(cc(80, 127));
  assert.equal(r.fired.length, 2);
  assert.equal(DEBOUNCE_MS, 150);
});

test('the debounce is per ACTION, not per CC: two CCs mapped to one action fire once', async () => {
  const r = claimed({ settings: { midi: { map: { 90: 'play_pause' } } } });
  await r.d.loadSettings();
  r.live.say(cc(80, 127));
  r.live.say(cc(90, 127));
  assert.equal(r.fired.length, 1);
});

test('different actions inside the same 150 ms are independent', () => {
  const r = claimed();
  r.live.say(cc(80, 127));
  r.live.say(cc(81, 127));
  assert.deepEqual(r.fired.map((f) => f[0]), ['play_pause', 'next_section']);
});

test('settings.midi.map (keys arrive as strings) overrides the defaults per CC', async () => {
  const r = claimed({ settings: { midi: { map: { '90': 'metronome_toggle', '80': 'loop_toggle' } } } });
  await r.d.loadSettings();
  r.live.say(cc(90, 127));
  r.live.say(cc(80, 127));
  assert.deepEqual(r.fired.map((f) => f[0]), ['metronome_toggle', 'loop_toggle']);
});

test('a map naming an unknown action does not throw; the artboard defaults still work', async () => {
  const r = claimed({ settings: { midi: { map: { '90': 'no_such_action' } } } });
  const warn = console.warn; console.warn = () => {};
  try { await r.d.loadSettings(); } finally { console.warn = warn; }
  r.live.say(cc(80, 127));
  assert.deepEqual(r.fired, [['play_pause', 'midi']]);
});

// ---- the Program Change rule, two keys -----------------------------------------------------

function pcRig(device) {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [device]));
  r.live.sent.length = 0;
  return r;
}

test('server toggle off: no agent_cmd is sent, and the message says which key is missing', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: false, pc_allowed_locally: true });
  const notices = [];
  r.d.onNotice((n) => notices.push(n));
  const out = await r.d.sendPatch('U01-1');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'pc_disabled');
  assert.deepEqual(r.live.sent, []);
  assert.match(out.message, /Send Program Changes/);
  assert.match(out.message, /Settings → Devices/);
  assert.equal(notices.length, 1);
});

test('agent-local key off: no agent_cmd, and the message names `practice-agent allow-pc`', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: false });
  const out = await r.d.sendPatch('U01-1');
  assert.equal(out.code, 'pc_disabled_locally');
  assert.deepEqual(r.live.sent, []);
  assert.match(out.message, /practice-agent allow-pc gx100 on/);
});

test('both keys on: select_patch goes out in the protocol\'s shape and resolves on agent_result', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: true });
  const p = r.d.sendPatch('U03-2');
  assert.equal(r.live.sent.length, 1);
  const cmd = r.live.sent[0];
  assert.equal(cmd.type, 'agent_cmd');
  assert.equal(cmd.op, 'select_patch');
  assert.equal(cmd.device_id, 'gx-1');
  assert.deepEqual(cmd.args, { patch_id: 'U03-2' });
  assert.equal(typeof cmd.req_id, 'string');
  r.live.say({ type: 'agent_result', req_id: cmd.req_id, ok: true, data: null });
  assert.deepEqual(await p, { ok: true, data: null });
});

test('a `pc_disabled` RESULT (the server refused: the toggle was switched off meanwhile) is explained', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: true });
  const notices = [];
  r.d.onNotice((n) => notices.push(n));
  const p = r.d.sendPatch('U01-1');
  r.live.say({ type: 'agent_result', req_id: r.live.sent[0].req_id, ok: false,
    error: { code: 'pc_disabled', message: 'Program Changes are off for this device in Settings' } });
  const out = await p;
  assert.equal(out.code, 'pc_disabled');
  assert.match(out.message, /Send Program Changes/);
  assert.match(out.message, /GX-100/);
  assert.equal(notices.length, 1);
});

test('a `pc_disabled_locally` RESULT (the agent refused) is explained with the exact command', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: true });
  const p = r.d.sendPatch('U01-1');
  r.live.say({ type: 'agent_result', req_id: r.live.sent[0].req_id, ok: false,
    error: { code: 'pc_disabled_locally', message: '' } });
  const out = await p;
  assert.equal(out.code, 'pc_disabled_locally');
  assert.match(out.message, /practice-agent allow-pc gx100 on/);
  assert.match(out.message, /Settings → Devices/); // and names the other key too
});

test('the same refusal is announced once, not on every section change; a success resets it', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: false });
  const notices = [];
  r.d.onNotice((n) => notices.push(n));
  await r.d.sendPatch('U01-1');
  await r.d.sendPatch('U01-2');
  assert.equal(notices.length, 1);
  r.live.say(agentFrame(true, [{ ...PEDAL, send_program_changes: true, pc_allowed_locally: true }]));
  const p = r.d.sendPatch('U01-3');
  r.live.say({ type: 'agent_result', req_id: r.live.sent.at(-1).req_id, ok: true });
  await p;
  r.live.say(agentFrame(true, [{ ...PEDAL, send_program_changes: false }]));
  await r.d.sendPatch('U01-4');
  assert.equal(notices.length, 2);
});

test('with no device that reports `patches`, sendPatch sends nothing and says nothing', async () => {
  const r = rig();
  r.d.start();
  r.live.setOpen(true);
  r.live.say(agentFrame(true, [FOOT_ONLY]));
  const notices = [];
  r.d.onNotice((n) => notices.push(n));
  const out = await r.d.sendPatch('U01-1');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no_patch_device');
  assert.deepEqual(r.live.sent, []);
  assert.deepEqual(notices, []);
});

test('the socket dropping mid-command resolves it as agent_offline instead of hanging', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: true });
  const p = r.d.sendPatch('U01-1');
  r.live.setOpen(false);
  assert.equal((await p).code, 'agent_offline');
});

test('a command that gets no answer times out', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: true, pc_allowed_locally: true });
  const p = r.d.sendPatch('U01-1');
  const t = r.timers.filter((x) => !x.cleared && x.ms !== SETTLE_MS).at(-1);
  t.fn();
  assert.equal((await p).code, 'timeout');
});

test('list_patches normalises a bare list and {patches:[...]}; sync_patches reports progress', async () => {
  const r = pcRig({ ...PEDAL, send_program_changes: false });
  const p = r.d.listPatches();
  assert.equal(r.live.sent[0].op, 'list_patches');
  r.live.say({ type: 'agent_result', req_id: r.live.sent[0].req_id, ok: true,
    data: { patches: [{ id: 'U01-1', name: 'Clean', index: 0 }, { nope: 1 }] } });
  assert.deepEqual((await p).patches, [{ id: 'U01-1', name: 'Clean', index: 0 }]);
  assert.deepEqual(normalizePatches([{ id: 'A', name: 'x' }]), [{ id: 'A', name: 'x', index: null }]);
  assert.deepEqual(normalizePatches(null), []);

  const seen = [];
  const s = r.d.syncPatches((pr) => seen.push(pr));
  const id = r.live.sent.at(-1).req_id;
  assert.equal(r.live.sent.at(-1).op, 'sync_patches');
  r.live.say({ type: 'agent_progress', req_id: id, done: 5, total: 128 });
  r.live.say({ type: 'agent_result', req_id: id, ok: true, data: null });
  assert.equal((await s).ok, true);
  assert.deepEqual(seen, [{ done: 5, total: 128 }]);
});

test('describeError is instrument-neutral and plain for every code', () => {
  for (const code of ['pc_disabled', 'pc_disabled_locally', 'agent_offline', 'no_device', 'timeout', 'driver_error', 'bad_request']) {
    const m = describeError(code, { name: 'Pedal', driver: 'drv' });
    assert.ok(m.length > 10, code);
    assert.ok(!/guitar|gx-?100/i.test(m), `${code} should not hard-code an instrument: ${m}`);
  }
});

await pending;
