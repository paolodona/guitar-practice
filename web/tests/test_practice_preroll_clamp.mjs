// web/tests/test_practice_preroll_clamp.mjs — the practice screen's lead-in
// must be the lead-in the audio actually has.
//
// FOUND LIVE 2026-09-26, Paolo, for-my-grana/46b90340 ("Theme", start_s 0.0)
// at 65%: "the playhead does not move for a couple of seconds, then the
// segment ends before the playhead reaches the end". Both engines clamp the
// pre-roll to what exists before start_s (player.js's renderClock and
// computeSliceFrames, clock.Render.effective_pre_roll_s server-side), so a
// section at t=0 plays with no lead-in at all. The screen subtracted the
// UNCLAMPED 4 beats at 111.99 BPM — 2.143s source, 3.30s at 65% — so the
// playhead sat in "Lead-in" while the section was already playing, then
// trailed the audio by that much for the whole lap.

import assert from 'node:assert/strict';
import { sectionPreRollSourceSeconds } from '../screens/practice.js';
import { renderClock } from '../player.js';

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL - ${name}`);
    console.error(err);
  }
}

const forMyGrana = {
  tempo: { bpm: 111.99, grid_offset_s: 0.119 },
  practice: { pre_roll_beats: 4.0 },
};

test('a section at t=0 has no lead-in (for-my-grana/46b90340)', () => {
  const section = { start_s: 0.0, end_s: 19.459948632997612 };
  assert.equal(sectionPreRollSourceSeconds(section, forMyGrana), 0);
});

test('a section closer to t=0 than its pre-roll gets only what exists', () => {
  const section = { start_s: 1.0, end_s: 10 };
  assert.equal(sectionPreRollSourceSeconds(section, forMyGrana), 1.0);
});

test('a section well into the song gets the full pre-roll', () => {
  const section = { start_s: 30, end_s: 40 };
  assert.ok(Math.abs(sectionPreRollSourceSeconds(section, forMyGrana) - 4 * 60 / 111.99) < 1e-9);
});

test('lead_in_beats overrides the song default, still clamped', () => {
  assert.ok(Math.abs(sectionPreRollSourceSeconds({ start_s: 30, lead_in_beats: 2 }, forMyGrana) - 2 * 60 / 111.99) < 1e-9);
  assert.equal(sectionPreRollSourceSeconds({ start_s: 0.5, lead_in_beats: 8 }, forMyGrana), 0.5);
});

test('no tempo means no pre-roll, never NaN', () => {
  const payload = { tempo: { bpm: 0 }, practice: { pre_roll_beats: 4 } };
  assert.equal(sectionPreRollSourceSeconds({ start_s: 30 }, payload), 0);
});

test('agrees with the render clock the engine plays from', () => {
  for (const start_s of [0, 0.7, 1.5, 2.2, 60]) {
    const section = { start_s, end_s: start_s + 10 };
    const screen = sectionPreRollSourceSeconds(section, forMyGrana);
    const clock = renderClock(
      { startS: start_s, endS: start_s + 10, preRollS: 4 * 60 / 111.99 }, 65,
    );
    assert.ok(Math.abs(screen - clock.preRollS) < 1e-9, `start_s=${start_s}: screen ${screen} vs render ${clock.preRollS}`);
  }
});

process.exit(failures === 0 ? 0 : 1);
