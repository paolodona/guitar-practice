// A rep stopped a second or two short of the section's end still counts
// (Paolo, 2026-12-23: recordings and sections carry a short tail). The screen
// asks with countTail() before a deliberate pause / restart / leave; the
// engines' own internal pauses never count anything.
import assert from 'node:assert/strict';
import { BufferEngine, RealtimeEngine, tailToleranceS } from '../player.js';

function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    console.error(`FAIL - ${name}`); console.error(err); process.exitCode = 1;
  }
}

function counted(engine) {
  const seen = [];
  engine.addEventListener('pass', (e) => seen.push(e.detail.sectionId));
  return seen;
}

// Realtime, at source second *atS* of a section spanning startS..endS.
function realtime(atS, { startS = 0, endS = 300, playing = true, qualified = true } = {}) {
  const engine = new RealtimeEngine({ currentTime: 0 });
  engine._section = { sectionId: 'sec1', startS, endS, preRollS: 0 };
  engine._sampleRate = 1000;
  engine._sliceStartS = startS;
  engine._sliceFrames = (endS - startS) * 1000;
  engine._loopStartFrame = 0;
  engine._report = { frame: (atS - startS) * 1000, contextTime: 0, playing };
  engine._qualified = qualified;
  return engine;
}

test('the tolerance is 3s, or a tenth of a short section', () => {
  assert.equal(tailToleranceS(0, 300), 3);
  assert.equal(tailToleranceS(60, 70), 1);
});

test('2s short of the end of a 5-minute song counts, once', () => {
  const engine = realtime(298);
  const seen = counted(engine);
  engine.countTail();
  engine.countTail();
  assert.deepEqual(seen, ['sec1']);
});

test('10s short does not count; neither does 2s short of a 10s lick', () => {
  for (const engine of [realtime(290), realtime(8, { endS: 10 })]) {
    const seen = counted(engine);
    engine.countTail();
    assert.deepEqual(seen, []);
  }
});

test('a lap that was seeked into, or is paused, does not count', () => {
  for (const engine of [realtime(299, { qualified: false }), realtime(299, { playing: false })]) {
    const seen = counted(engine);
    engine.countTail();
    assert.deepEqual(seen, []);
  }
});

test('the buffer engine counts the same way', () => {
  const engine = new BufferEngine({ currentTime: 0 });
  engine._section = { sectionId: 'sec1', startS: 0, endS: 300, preRollS: 0 };
  engine._playing = true;
  engine._qualified = true;
  engine.sourcePosition = () => 298.5;
  const seen = counted(engine);
  engine.countTail();
  engine.countTail();
  assert.deepEqual(seen, ['sec1']);
});
