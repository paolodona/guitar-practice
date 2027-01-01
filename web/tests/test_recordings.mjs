// web/tests/test_recordings.mjs — the Bridge's recordings: fetched in pieces, uploaded once.

import assert from 'node:assert/strict';
import { createBridge, TOKEN_KEY } from '../bridge.js';
import { addToLibrary, lengthLabel, takeLabel } from '../screens/recordings.js';

assert.equal(takeLabel('20270101-214512-02'), '1 Jan, 21:45, part 2');
assert.equal(lengthLabel(65.4), '1:05');
console.log('ok - labels');

{
  const whole = Buffer.from('RIFF-0123456789');
  class Socket {
    constructor() { Socket.last = this; }
    say(m) { queueMicrotask(() => this.onmessage({ data: JSON.stringify(m) })); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.type === 'hello') this.say({ type: 'status', pedal: false, takes: 1 });
      else this.say({ type: 'result', id: m.id, ok: true, total: whole.length,
        data: whole.subarray(m.offset, m.offset + 4).toString('base64') });
    }
    close() {}
  }
  const bridge = createBridge({ WebSocket: Socket, storage: { getItem: (k) => (k === TOKEN_KEY ? 'c' : null) },
    setTimeout: () => 0, clearTimeout: () => {} });
  bridge.start();
  Socket.last.onopen();
  await new Promise((r) => setImmediate(r));
  assert.equal(bridge.state().takes, 1);
  const out = await bridge.getTake('20270101-214512-01');
  assert.equal(Buffer.from(await out.blob.arrayBuffer()).toString(), whole.toString());
  console.log('ok - a recording comes in pieces and is put together');
}

{
  const calls = [];
  const api = (fail) => ({
    postForm: async (path, form) => { calls.push([path, form.get('title'), form.get('file').name]); return { id: 's9' }; },
    post: async (path, body) => { calls.push([path, body]); if (fail) throw new Error('409'); },
  });
  const blob = new Blob(['x']);
  const setlist = { id: 'l1', version: 3 };
  assert.deepEqual(await addToLibrary(blob, 't', { title: 'Song', artist: '', setlist }, api(false)), { warning: '' });
  assert.deepEqual(calls, [['/songs', 'Song', 't.wav'], ['/setlists/l1/entries', { song_id: 's9', expected_version: 3 }]]);
  // the upload happened: a set list that moved on must not make it look as if nothing did
  assert.match((await addToLibrary(blob, 't', { title: 'Song', setlist }, api(true))).warning, /in your library/);
  calls.length = 0;
  await addToLibrary(blob, 't', { songId: 's1' }, api(false));
  assert.deepEqual(calls, [['/songs/s1/audio', null, 't.wav']]);
  console.log('ok - added to the library');
}
