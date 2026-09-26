// web/tests/test_realtime_position.mjs — RealtimeEngine.sourcePosition():
// the worklet's audible-frame reports turned into SOURCE seconds, so the
// practice screen reads one position from whichever engine is audible
// instead of integrating wall-clock time of its own.

import assert from 'node:assert/strict';
import { RealtimeEngine, HybridEngine } from '../player.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);

const SR = 1000;
/** An engine as loadSection() leaves it for a [60, 90) section with a 2s
 *  lead-in: slice [58, 90) source seconds = 32000 frames, loop from 2000. */
function makeEngine(speedPct = 50) {
  const ctx = { currentTime: 0 };
  const engine = new RealtimeEngine(ctx);
  engine._node = { port: { postMessage() {} } };
  engine._section = { sectionId: 's', loop: true };
  engine._sampleRate = SR;
  engine._sliceStartS = 58;
  engine._sliceEndS = 90;
  engine._loopStartFrame = 2000;
  engine._sliceFrames = 32000;
  engine._speedPct = speedPct;
  return { engine, ctx };
}
const report = (engine, frame, contextTime, playing = true) =>
  engine._onWorkletMessage({ type: 'position', frame, contextTime, playing }, () => {});

test('unknown until the worklet has said anything', () => {
  const { engine } = makeEngine();
  assert.equal(engine.sourcePosition(), null);
});

test('a report is source seconds: slice start + frame / sampleRate', () => {
  const { engine, ctx } = makeEngine();
  ctx.currentTime = 5;
  report(engine, 3000, 5);
  near(engine.sourcePosition(), 61, 'frame 3000');
});

test('between reports it extrapolates at the playing speed', () => {
  const { engine, ctx } = makeEngine(50);
  report(engine, 3000, 5);
  ctx.currentTime = 5.1; // 0.1s of output at 50% = 0.05 source seconds
  near(engine.sourcePosition(), 61.05, 'extrapolated');
});

test('paused does not extrapolate', () => {
  const { engine, ctx } = makeEngine();
  report(engine, 3000, 5, false);
  ctx.currentTime = 9;
  near(engine.sourcePosition(), 61, 'paused');
});

test('extrapolating past the end wraps to the loop start, not the lead-in', () => {
  const { engine, ctx } = makeEngine(100);
  report(engine, 31900, 10);
  ctx.currentTime = 10.3; // 300 frames on: 200 past the end
  near(engine.sourcePosition(), 60.2, 'wrapped');
});

test('a seek is reflected at once, before the worklet answers', () => {
  const { engine, ctx } = makeEngine();
  report(engine, 3000, 5, true);
  ctx.currentTime = 5.02;
  engine.seek(75);
  near(engine.sourcePosition(), 75, 'seek target');
});

test('HybridEngine answers from whichever engine is audible', () => {
  const hybrid = new HybridEngine({ currentTime: 0 });
  assert.equal(hybrid.sourcePosition(), null, 'nothing loaded');
  const { engine } = makeEngine();
  report(engine, 3000, 0, false);
  hybrid._realtime = engine;
  hybrid._active = 'realtime';
  near(hybrid.sourcePosition(), 61, 'realtime active');
});

process.exit(failures === 0 ? 0 : 1);
