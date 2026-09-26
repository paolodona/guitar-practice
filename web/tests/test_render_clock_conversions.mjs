// web/tests/test_render_clock_conversions.mjs — renderClock's toPlayback/
// toSource are clock.to_playback/to_source (src/woodshed/clock.py), the one
// place the two clocks convert on this side of the wire. Same numbers as
// tests/test_clock.py's shape: a [60, 90) section, 2s lead-in, 50%.

import assert from 'node:assert/strict';
import { renderClock, effectivePreRollS } from '../player.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

const SECTION = { startS: 60, endS: 90, preRollS: 2, crossfadeMs: 10 };

test('section start lands at loopStart; render t=0 is the lead-in head', () => {
  const c = renderClock(SECTION, 50);
  near(c.toPlayback(60), c.loopStart, 'start_s');
  near(c.toPlayback(58), 0, 'start_s - pre_roll');
  near(c.toPlayback(90), c.total, 'end_s');
});

test('toSource inverts toPlayback at every speed', () => {
  for (const pct of [40, 50, 65, 100, 110]) {
    const c = renderClock(SECTION, pct);
    for (const s of [58, 60, 71.3, 90]) near(c.toSource(c.toPlayback(s)), s, `${pct}% @ ${s}`);
  }
});

test('a section at t=0 has no lead-in: playback 0 IS the section start', () => {
  const c = renderClock({ startS: 0, endS: 19.46, preRollS: 2.143, crossfadeMs: 10 }, 65);
  assert.equal(c.preRollS, 0);
  assert.equal(c.loopStart, 0);
  near(c.toSource(0), 0, 'playback 0');
  near(c.toSource(10), 6.5, 'playback 10s at 65%');
});

test('effectivePreRollS clamps to what exists before start_s', () => {
  assert.equal(effectivePreRollS(0, 2), 0);
  assert.equal(effectivePreRollS(0.5, 2), 0.5);
  assert.equal(effectivePreRollS(60, 2), 2);
});

process.exit(failures === 0 ? 0 : 1);
