// web/tests/test_bridge_client.mjs — web/bridge.js (gx100-bridge/1) and how devices.js uses it.
// Plain node script: the socket, storage and timers are fakes.

import assert from 'node:assert/strict';
import { createBridge, BAD_TOKEN, BRIDGE_URL, TOKEN_KEY } from '../bridge.js';
import { createDevices } from '../devices.js';
import { on as onAction } from '../actions.js';
import { resolveCcMap } from '../midi.js';
import { patchPosition, PATCH_LEAD_S } from '../gx100.js';

const tick = () => new Promise((r) => setImmediate(r));

function fakes({ token = 'code1' } = {}) {
  const items = new Map(token ? [[TOKEN_KEY, token]] : []);
  const sockets = [];
  const timers = [];
  class Socket {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.closed = true; }
    say(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  }
  const bridge = createBridge({
    WebSocket: Socket,
    storage: {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v) => items.set(k, v),
      removeItem: (k) => items.delete(k),
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  return { bridge, sockets, timers, items };
}

const STATUS = { type: 'status', protocol: 'gx100-bridge/1', pedal: true, memory: 'U01-1',
  name: 'CLEAN', mode: 'PRACTICE', allowed: true, busy: null };

function connect(bridge, sockets, status = STATUS) {
  bridge.start();
  const ws = sockets.at(-1);
  ws.onopen();
  ws.say(status);
  return ws;
}

// A computer with no code never opens a socket (so nobody is asked for local network access).
{
  const { bridge, sockets } = fakes({ token: null });
  bridge.start();
  assert.equal(sockets.length, 0);
  assert.equal(bridge.state().paired, false);
  console.log('ok - no code, no connection');
}

// hello carries the code; select is answered by id; a refusal is put in plain words.
{
  const { bridge, sockets } = fakes();
  const ws = connect(bridge, sockets);
  assert.equal(ws.url, BRIDGE_URL);
  assert.deepEqual(ws.sent[0], { type: 'hello', token: 'code1' });
  const good = bridge.select('U40-2');
  assert.deepEqual(ws.sent[1], { type: 'select', memory: 'U40-2', id: ws.sent[1].id });
  ws.say({ type: 'result', id: ws.sent[1].id, ok: true, memory: 'U40-2' });
  assert.equal((await good).ok, true);
  const bad = bridge.select('U01-2');
  ws.say({ type: 'result', id: ws.sent[2].id, ok: false, error: { code: 'not_allowed' } });
  assert.match((await bad).message, /switched off in the GX-100 Bridge/);
  console.log('ok - hello, select, refusal');
}

// A wrong code stops; any other close retries, and a request in flight is answered.
{
  const { bridge, sockets, timers } = fakes();
  const ws = connect(bridge, sockets);
  const inFlight = bridge.select('U01-1');
  ws.onclose({ code: 1006 });
  assert.equal((await inFlight).code, 'bridge_offline');
  const retry = timers.at(-1);
  assert.equal(retry.ms, 2000);
  retry.fn();
  assert.equal(sockets.length, 2);
  sockets[1].onclose({ code: BAD_TOKEN });
  assert.equal(bridge.state().refused, true);
  bridge.wake();
  assert.equal(sockets.length, 2);
  console.log('ok - retry, and stop on a wrong code');
}

// devices.js: the Bridge takes the patches and the footswitch, and nothing is heard twice.
{
  const { bridge, sockets } = fakes();
  const handlers = new Map();
  const live = {
    sent: [],
    on(type, cb) { handlers.set(type, cb); return () => {}; },
    onStatus() { return () => {}; },
    send(obj) { this.sent.push(obj); return true; },
    isOpen: () => true,
  };
  let attaches = 0;
  const midi = { resolveCcMap, hasAccess: () => false, attach: async () => { attaches += 1; return () => {}; } };
  const pressed = [];
  onAction('play_pause', () => pressed.push('play_pause'));
  let t = 1000;
  const devices = createDevices({
    live, midi, bridge, get: async () => ({}), now: () => t,
    win: null, doc: null, setTimeout: () => 0, clearTimeout: () => {},
  });
  devices.claimInput();
  devices.start();
  const ws = sockets.at(-1);
  ws.onopen();
  ws.say(STATUS);
  await tick();
  assert.deepEqual(devices.capabilities(), { devices: true, footswitch: true, patches: true,
    bridge: true, capture: false, agent: false, webMidi: false });
  assert.equal(attaches, 0);
  assert.ok(ws.sent.some((m) => m.type === 'claim_input'));

  const cc = Number(Object.entries(resolveCcMap(undefined)).find(([, name]) => name === 'play_pause')[0]);
  ws.say({ type: 'input', kind: 'cc', channel: 1, number: cc, value: 127 });
  t += 1000;
  handlers.get('input')({ type: 'input', kind: 'cc', number: cc, value: 127 }); // the agent, same foot
  assert.deepEqual(pressed, ['play_pause']);

  const sent = devices.sendPatch('U02-1');
  const req = ws.sent.at(-1);
  assert.equal(req.type, 'select');
  ws.say({ type: 'result', id: req.id, ok: true });
  assert.equal((await sent).ok, true);
  assert.ok(!live.sent.some((m) => m.type === 'agent_cmd'));

  const notices = [];
  devices.onNotice((n) => notices.push(n.code));
  const refusal = devices.sendPatch('U02-2');
  ws.say({ type: 'result', id: ws.sent.at(-1).id, ok: false, error: { code: 'no_pedal' } });
  await refusal;
  assert.deepEqual(notices, ['no_pedal']);
  console.log('ok - devices.js uses the Bridge, once');
}

// The change is sent a little early, by the speed, and never past the looped section.
{
  const section = { start_s: 10, end_s: 20 };
  assert.equal(patchPosition(12, 100, section), 12 + PATCH_LEAD_S);
  assert.equal(patchPosition(12, 50, section), 12 + PATCH_LEAD_S / 2);
  assert.equal(patchPosition(8, 100, section), 10);
  assert.ok(patchPosition(19.99, 100, section) < 20);
  console.log('ok - lead');
}
