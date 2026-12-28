// web/tests/test_pitch.mjs — the trainer's ear, against synthetic plucks: every note it can be
// asked for, in every tuning, at both common sample rates. A real guitar through a real phone
// microphone is NOT covered here.

import assert from 'node:assert/strict';
import { detect, listen, meterShare, midiOf, NoteTracker } from '../pitch.js';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

let seed = 1;
const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
function pluck(midi, sr, harmonics = [1, 0.7, 0.5, 0.3, 0.2], gain = 0.1) {
  const f = 440 * 2 ** ((midi - 69) / 12);
  return Float32Array.from({ length: 8192 }, (_, i) => gain * (noise() * 0.05
    + harmonics.reduce((x, a, k) => x + a * Math.sin((2 * Math.PI * f * (k + 1) * i) / sr + k), 0)));
}

await test('every note from B standard\'s low string to fret 19, with a strong or a weak fundamental', () => {
  for (const sr of [44100, 48000]) {
    for (let midi = 35; midi <= 83; midi++) {
      for (const h of [[1, 0.7, 0.5, 0.3, 0.2], [0.25, 1, 0.8, 0.4, 0.3]]) {
        const got = detect(pluck(midi, sr, h), sr);
        assert.ok(got && Math.abs(midiOf(got.hz) - midi) < 0.2, `${sr} Hz, note ${midi}: ${got && midiOf(got.hz)}`);
      }
    }
  }
});

await test('every note of a bass, a low B in C standard included, heard as a phone hears it', () => {
  for (const sr of [44100, 48000]) {
    for (let midi = 19; midi <= 67; midi++) { // the fundamental all but gone
      const got = detect(pluck(midi, sr, [0.05, 1, 0.8, 0.5, 0.3, 0.2]), sr, [17, 69]);
      assert.ok(got && Math.abs(midiOf(got.hz) - midi) < 0.25, `${sr} Hz, note ${midi}: ${got && midiOf(got.hz)}`);
    }
  }
});

await test('silence and noise are not notes', () => {
  assert.equal(detect(new Float32Array(8192), 48000), null);
  assert.equal(detect(Float32Array.from({ length: 8192 }, () => noise() * 0.4), 48000), null);
});

function tracked() {
  const notes = [];
  const tracker = new NoteTracker((n, since) => notes.push([n, since]));
  let now = 0;
  const play = (midi, frames, rms = 0.1) => {
    for (let i = 0; i < frames; i++) { now += 35; tracker.frame(midi === null ? null : { hz: 440 * 2 ** ((midi - 69) / 12), rms }, now); }
  };
  return { notes, tracker, play };
}

await test('the note waited for counts after 5 frames, any other after 8', () => {
  const { notes, tracker, play } = tracked();
  tracker.expect = 57;
  play(55, 7); // sliding through
  play(57, 5);
  assert.deepEqual(notes.map((n) => n[0]), [57]);
  play(60, 7);
  assert.equal(notes.length, 1);
  play(60, 1);
  assert.deepEqual(notes.map((n) => n[0]), [57, 60]);
});

await test('a voice glides, a string does not: a moving pitch is never a note', () => {
  const { notes, tracker, play } = tracked();
  tracker.expect = 57;
  for (let i = 0; i < 40; i++) play(56.7 + (i % 8) * 0.09, 1);
  assert.deepEqual(notes, []);
});

await test('a ringing note is reported once, also when talk covers it; struck again it is a new one', () => {
  const { notes, play } = tracked();
  play(57, 10, 0.1);
  play(57, 10, 0.03);
  play(null, 6);
  play(57, 10, 0.02);
  assert.equal(notes.length, 1);
  play(57, 9, 0.1);
  assert.equal(notes.length, 2);
});

await test('the octave a dying string leaves behind is not a note, a plucked octave is', () => {
  const { notes, play } = tracked();
  play(40, 10, 0.1);
  play(40, 5, 0.03);
  play(52, 12, 0.02);
  assert.deepEqual(notes.map((n) => n[0]), [40]);
  play(52, 8, 0.1);
  assert.deepEqual(notes.map((n) => n[0]), [40, 52]);
});

await test('after the app has played the note itself, only what is still sounding later counts', () => {
  const { notes, tracker, play } = tracked();
  tracker.expect = 57;
  play(57, 6);
  tracker.forgetSound();
  play(57, 2);
  assert.equal(notes.length, 1);
  assert.equal(tracker.sounding, null);
});

await test('a note says when it was first heard, not when it was believed', () => {
  const { notes, play } = tracked();
  play(57, 8);
  assert.deepEqual(notes, [[57, 35]]);
});

await test('a faint note is heard, over mains hum and a noisy room', () => {
  for (let midi = 38; midi <= 83; midi++) {
    const x = pluck(midi, 48000, [1, 0.7, 0.5, 0.3, 0.2], 0.003);
    const got = detect(x.map((v, i) => v + 0.001 * Math.sin((2 * Math.PI * 50 * i) / 48000) + 0.001 * noise()), 48000);
    assert.ok(got && Math.abs(midiOf(got.hz) - midi) < 0.25, `note ${midi}: ${got && midiOf(got.hz)}`);
  }
});

await test('no microphone is an error to catch, and stopping lets the microphone go', async () => {
  await assert.rejects(listen({}, new NoteTracker(() => {}), { mediaDevices: undefined }));
  let stopped = 0;
  const asked = [];
  const mediaDevices = { getUserMedia: async (c) => { asked.push(c); return { getTracks: () => [{ stop: () => { stopped += 1; } }] }; } };
  const node = { connect() {}, disconnect() {} };
  const ctx = { sampleRate: 48000, createAnalyser: () => ({ getFloatTimeDomainData() {} }), createMediaStreamSource: () => node };
  const stop = await listen(ctx, new NoteTracker(() => {}), { mediaDevices });
  stop();
  assert.equal(stopped, 1);
  assert.deepEqual(asked[0].audio, { echoCancellation: false, noiseSuppression: false, autoGainControl: false });
});

await test('the meter runs from the quietest thing listened to (-70 dB) up to -10 dB', () => {
  assert.equal(meterShare(0), 0);
  assert.equal(meterShare(0.0003), 0);
  assert.ok(Math.abs(meterShare(0.01) - 0.5) < 0.001);
  assert.equal(meterShare(1), 1);
});

await test('every frame says how loud and what pitch, also when there is no clear note', async () => {
  const mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
  const node = { connect() {}, disconnect() {} };
  for (const [signal, pitched] of [[pluck(57, 48000), true], [Float32Array.from({ length: 8192 }, () => noise() * 0.4), false]]) {
    const ctx = { sampleRate: 48000, createMediaStreamSource: () => node,
      createAnalyser: () => ({ getFloatTimeDomainData(out) { out.set(signal.subarray(0, out.length)); } }) };
    let stop;
    const frame = await new Promise((resolve) => {
      listen(ctx, new NoteTracker(() => {}), { mediaDevices, onFrame: resolve }).then((s) => { stop = s; });
    });
    stop();
    assert.ok(frame.rms > 0.01, `rms ${frame.rms}`);
    if (pitched) assert.ok(Math.abs(midiOf(frame.hz) - 57) < 0.2); else assert.equal(frame.hz, null);
  }
});

await test('a low E whose third harmonic dominates is an E, not the B above', () => {
  // a small microphone loses most of an 82 Hz fundamental: heard as B (Paolo, 2026-12-28)
  for (const sr of [44100, 48000]) {
    for (const h of [[0.1, 0.3, 1, 0.2], [0.05, 0.2, 1, 0.1], [0.25, 1, 0.8], [0.05, 0.5, 1, 0.4, 0.3]]) {
      for (const midi of [38, 40, 45]) {
        const got = detect(pluck(midi, sr, h), sr, [36, 85]);
        assert.ok(got && Math.abs(midiOf(got.hz) - midi) < 0.25, `${sr} Hz, note ${midi}, ${h}: ${got && midiOf(got.hz)}`);
      }
    }
  }
});

if (failures) process.exitCode = 1;
