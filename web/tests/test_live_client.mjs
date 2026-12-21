// web/tests/test_live_client.mjs — docs/09 task 3.5: web/live.js, the live-hub client.
// Plain node script like its neighbours (`node web/tests/test_live_client.mjs`). The
// WebSocket and the timers are injected, so nothing here sleeps or opens a socket.

import assert from 'node:assert/strict';
import { createLive, backoffMs, HEARTBEAT_MS } from '../live.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      console.error(`FAIL - ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  });
}

function rig(location = { protocol: 'https:', host: 'practice.test' }) {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.sent = [];
      sockets.push(this);
    }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
    open() { this.onopen?.({}); }
    say(obj) { this.onmessage?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) }); }
    drop(code = 1006) { this.onclose?.({ code }); }
  }
  const timers = [];
  const intervals = [];
  const live = createLive({
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t; },
    clearInterval: (t) => { t.cleared = true; },
    WebSocket: FakeSocket,
    location,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { t.cleared = true; },
    random: () => 0, // no jitter: delays are exactly the backoff
  });
  const fire = () => timers.filter((t) => !t.cleared).pop().fn();
  return { live, sockets, timers, fire, intervals };
}

test('connects to /api/v1/live, wss on https and ws on http', () => {
  const a = rig();
  a.live.connect();
  assert.equal(a.sockets[0].url, 'wss://practice.test/api/v1/live');
  const b = rig({ protocol: 'http:', host: 'localhost:8000' });
  b.live.connect();
  assert.equal(b.sockets[0].url, 'ws://localhost:8000/api/v1/live');
});

test('onSetlistChanged receives setlist_changed messages only', () => {
  const { live, sockets } = rig();
  const got = [];
  live.onSetlistChanged((m) => got.push(m));
  live.connect();
  sockets[0].open();
  sockets[0].say({ type: 'render_ready', key: 'k' });
  sockets[0].say({ type: 'pong' });
  sockets[0].say('not json{');
  sockets[0].say({ type: 'setlist_changed', setlist_id: 's', version: 2, kind: 'entry_removed' });
  assert.deepEqual(got.map((m) => m.version), [2]);
});

test('onSetlistChanged returns an unsubscribe', () => {
  const { live, sockets } = rig();
  const got = [];
  const off = live.onSetlistChanged((m) => got.push(m));
  live.connect();
  off();
  sockets[0].say({ type: 'setlist_changed', version: 1 });
  assert.equal(got.length, 0);
});

test('a throwing listener does not stop the others', () => {
  const { live, sockets } = rig();
  const got = [];
  live.onSetlistChanged(() => { throw new Error('boom'); });
  live.onSetlistChanged((m) => got.push(m));
  live.connect();
  sockets[0].say({ type: 'setlist_changed', version: 1 });
  assert.equal(got.length, 1);
});

test('a dropped socket reconnects with growing backoff, reset by a good open', () => {
  const { live, sockets, timers, fire } = rig();
  live.connect();
  sockets[0].drop();
  sockets[0].drop(); // a second close event on the same socket must not schedule twice
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, backoffMs(0, () => 0));
  fire();
  assert.equal(sockets.length, 2);
  sockets[1].drop();
  assert.ok(timers[1].ms > timers[0].ms);
  fire();
  sockets[2].open();
  sockets[2].drop();
  assert.equal(timers[2].ms, timers[0].ms); // reset after a successful open
});

test('backoff is capped', () => {
  assert.ok(backoffMs(50, () => 0) <= 30000);
  assert.ok(backoffMs(50, () => 0.999) <= 30000 * 1.25);
});

test('a reconnect (not the first connect) tells onReconnect listeners to resync', () => {
  const { live, sockets, fire } = rig();
  let resyncs = 0;
  live.onReconnect(() => { resyncs += 1; });
  live.connect();
  sockets[0].open();
  assert.equal(resyncs, 0);
  sockets[0].drop();
  fire();
  sockets[1].open();
  assert.equal(resyncs, 1);
});

test('close code 1008 (signed out / bad origin) stops reconnecting', () => {
  const { live, sockets, timers } = rig();
  live.connect();
  sockets[0].drop(1008);
  assert.equal(timers.length, 0);
});

test('close() ends the socket and cancels a pending reconnect', () => {
  const { live, sockets, timers, fire } = rig();
  live.connect();
  sockets[0].drop();
  live.close();
  assert.equal(timers[0].cleared, true);
  const n = sockets.length;
  timers[0].fn(); // even a timer that fires anyway must not reopen a closed client
  assert.equal(sockets.length, n);
  live.connect();
  live.close();
  assert.equal(sockets.at(-1).closed, true);
});

test('connect() twice does not open two sockets', () => {
  const { live, sockets } = rig();
  live.connect();
  live.connect();
  assert.equal(sockets.length, 1);
});

// ---- task 5.5: the device relay on the same socket -------------------------------------

test('the `agent` frame the server sends first is delivered to on("agent") and ignored by setlist listeners', () => {
  const { live, sockets } = rig();
  const agents = [];
  const lists = [];
  live.on('agent', (m) => agents.push(m));
  live.onSetlistChanged((m) => lists.push(m));
  live.connect();
  sockets[0].open();
  sockets[0].say({ type: 'agent', online: true, devices: [{ id: 'd1', capabilities: ['footswitch'], send_program_changes: false }] });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].online, true);
  assert.equal(agents[0].devices[0].id, 'd1');
  assert.equal(lists.length, 0);
});

test('an unsubscribed message type, or one with no type, is dropped without error', () => {
  const { live, sockets } = rig();
  live.connect();
  sockets[0].open();
  assert.doesNotThrow(() => {
    sockets[0].say({ type: 'agent', online: false, devices: [] });
    sockets[0].say({ type: 'something_new_from_a_newer_server' });
    sockets[0].say({ no_type: 1 });
    sockets[0].say('null');
    sockets[0].say('[1,2]');
  });
});

test('on() returns an unsubscribe, and a throwing typed listener does not stop the next', () => {
  const { live, sockets } = rig();
  const got = [];
  live.on('input', () => { throw new Error('boom'); });
  const off = live.on('input', (m) => got.push(m.number));
  live.connect();
  sockets[0].say({ type: 'input', number: 80 });
  off();
  sockets[0].say({ type: 'input', number: 81 });
  assert.deepEqual(got, [80]);
});

test('send() writes JSON only while the socket is open; false before open and after drop', () => {
  const { live, sockets } = rig();
  assert.equal(live.send({ type: 'claim_input' }), false); // never connected
  live.connect();
  assert.equal(live.send({ type: 'claim_input' }), false); // connecting
  sockets[0].open();
  assert.equal(live.isOpen(), true);
  assert.equal(live.send({ type: 'claim_input' }), true);
  assert.deepEqual(sockets[0].sent, [{ type: 'claim_input' }]);
  sockets[0].drop();
  assert.equal(live.isOpen(), false);
  assert.equal(live.send({ type: 'claim_input' }), false);
});

test('onStatus hears open and closed, including a close() we asked for', () => {
  const { live, sockets, fire } = rig();
  const seen = [];
  live.onStatus((s) => seen.push(s));
  live.connect();
  sockets[0].open();
  sockets[0].drop();
  fire();
  sockets[1].open();
  live.close();
  assert.deepEqual(seen, ['open', 'closed', 'open', 'closed']);
});

test('a ping goes out every 20 s while open, and the heartbeat stops on drop', () => {
  const { live, sockets, intervals } = rig();
  live.connect();
  sockets[0].open();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, HEARTBEAT_MS);
  assert.equal(HEARTBEAT_MS, 20000);
  intervals[0].fn();
  assert.deepEqual(sockets[0].sent, [{ type: 'ping' }]);
  sockets[0].drop();
  assert.equal(intervals[0].cleared, true);
});

await pending;
