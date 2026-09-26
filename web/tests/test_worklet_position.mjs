// web/tests/test_worklet_position.mjs — the real-time worklet reports where
// the AUDIBLE output is, and its lap boundary fires when the lap is heard,
// not when the stretcher's input pointer wraps.
//
// Until 2026-09-26 'boundary' was posted from _feedSource, the moment
// `readPos` reached the end of the slice. The stretcher still held
// startDelay + whatever it had buffered, so the pass (and the practice
// screen's playhead reset, and HybridEngine's hard cut to the buffer engine)
// all landed early. The worklet itself is driven here, with a fake Rubber
// Band that behaves like one at the level this file cares about: output =
// input * timeRatio, delayed by startDelay.

import assert from 'node:assert/strict';

const SR = 1000; // small numbers keep the arithmetic legible
const QUANTUM = 128;

let registered = null;
globalThis.sampleRate = SR;
globalThis.currentTime = 0;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { posted: [], postMessage(m) { this.posted.push(m); } }; } };
globalThis.registerProcessor = (_name, cls) => { registered = cls; };

function fakeRubberBand() {
  const memory = { buffer: new ArrayBuffer(1 << 20) };
  let brk = 16;
  const st = { ratio: 1, fedOut: 0, retrieved: 0 };
  const DELAY = 64;
  return {
    memory,
    wasm_malloc: (n) => { const p = brk; brk += (n + 15) & ~15; return p; },
    wasm_free() {},
    rb_new: (_sr, _ch, _opts, ratio) => { st.ratio = ratio; return 1; },
    rb_delete() {},
    rb_set_max_process_size() {},
    rb_get_start_delay: () => DELAY,
    rb_get_preferred_start_pad: () => Math.round(DELAY / st.ratio),
    rb_process: (_rb, _ptrs, k) => { st.fedOut += k * st.ratio; },
    rb_available: () => Math.floor(st.fedOut) - st.retrieved,
    rb_get_samples_required: () => 64,
    rb_retrieve: (_rb, _ptrs, want) => {
      const got = Math.min(want, Math.floor(st.fedOut) - st.retrieved);
      st.retrieved += got;
      return got;
    },
    rb_reset: () => { st.fedOut = 0; st.retrieved = 0; },
    rb_set_time_ratio: (_rb, r) => { st.ratio = r; },
    rb_set_pitch_scale() {},
  };
}

WebAssembly.Instance = function FakeInstance() { return { exports: fakeRubberBand() }; };
await import(new URL('../vendor/rubberband/worklet.js', import.meta.url).href);

function makeLooper({ sourceLen = 2000, loopStartFrame = 500, timeRatio = 2, loop = true } = {}) {
  const src = new Float32Array(sourceLen);
  globalThis.currentTime = 0;
  return new registered({
    processorOptions: { module: null, source: [src], channels: 1, loopStartFrame, timeRatio, pitchScale: 1, loop },
  });
}

/** Run n quanta, advancing the global clock the way the audio thread does. */
function run(p, n) {
  const out = [new Float32Array(QUANTUM)];
  for (let i = 0; i < n; i++) {
    p.process([], [out]);
    globalThis.currentTime += QUANTUM / SR;
  }
}

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

const boundaries = (p) => p.port.posted.filter((m) => m.type === 'boundary');
const positions = (p) => p.port.posted.filter((m) => m.type === 'position');

await test('the boundary fires when the lap has been HEARD, not when the input wraps', () => {
  // 2000 input frames at ratio 2 = 4000 output frames = 4.0s of audio.
  const p = makeLooper();
  p._onMessage({ type: 'play' });
  run(p, 30); // 3.84s of output: the input pointer has long since wrapped
  assert.equal(boundaries(p).length, 0, 'boundary fired before the lap was audible');
  run(p, 2); // 4.096s
  assert.equal(boundaries(p).length, 1);
  const t = boundaries(p)[0].contextTime;
  assert.ok(t >= 3.84 && t <= 4.0 + 1e-9, `boundary at ${t}s, lap ends audibly at 4.0s`);
});

await test('position reports the audible input frame at the quantum start', () => {
  const p = makeLooper();
  p._onMessage({ type: 'play' });
  run(p, 10);
  const last = positions(p).at(-1);
  assert.ok(last, 'no position report while playing');
  // At ratio 2, audible input frame = output frames emitted / 2.
  const expected = (last.contextTime * SR) / 2;
  assert.ok(Math.abs(last.frame - expected) <= 1, `frame ${last.frame} vs ${expected}`);
  assert.equal(last.playing, true);
});

await test('after a wrap the reported position is inside the loop region, not the lead-in', () => {
  const p = makeLooper();
  p._onMessage({ type: 'play' });
  run(p, 40); // 5.12s: 1.12s into lap 2, i.e. 560 input frames past loopStart
  const last = positions(p).at(-1);
  assert.ok(last.frame >= 500 && last.frame < 2000, `frame ${last.frame}`);
  const expected = 500 + ((last.contextTime * SR) / 2 - 2000);
  assert.ok(Math.abs(last.frame - expected) <= 1, `frame ${last.frame} vs ${expected}`);
});

await test('pause and seek report immediately, so the main thread never extrapolates from stale data', () => {
  const p = makeLooper();
  p._onMessage({ type: 'play' });
  run(p, 5);
  p._onMessage({ type: 'pause' });
  assert.equal(positions(p).at(-1).playing, false);
  p._onMessage({ type: 'seek', frame: 1200 });
  assert.equal(positions(p).at(-1).frame, 1200);
});

await test('a ratio change mid-lap re-scales the audible position from then on', () => {
  const p = makeLooper();
  p._onMessage({ type: 'play' });
  run(p, 10);
  p._onMessage({ type: 'setRatio', ratio: 1 });
  const before = positions(p).at(-1); // setRatio reports immediately
  run(p, 10);
  const after = positions(p).at(-1);
  // At ratio 1 the audible input advances one frame per output frame.
  const expected = (after.contextTime - before.contextTime) * SR;
  assert.ok(Math.abs((after.frame - before.frame) - expected) <= 1,
    `advanced ${after.frame - before.frame}, expected ${expected}`);
});

process.exit(failures === 0 ? 0 : 1);
