// web/tests/test_patch_nudge.mjs — moving a patch change finely from its popup on the song screen.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { positionLabel, stepBeat, movedCue } from '../timeline.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

// 120 bpm: a beat every 0.5 s, bar 1 starting at 1.0 s
const TEMPO = { bpm: 120, grid_offset_s: 1, time_signature: '4/4' };

test('the position reads as m:ss and as bar and beat', () => {
  assert.equal(positionLabel(1, TEMPO), '0:01.00 · bar 1 beat 1');
  assert.equal(positionLabel(65.5, TEMPO), '1:05.50 · bar 33 beat 2');
});

test('off the beat, it says by how much', () => {
  assert.equal(positionLabel(3.04, TEMPO), '0:03.04 · bar 2 beat 1 +0.04s');
  assert.equal(positionLabel(2.95, TEMPO), '0:02.95 · bar 2 beat 1 −0.05s');
});

test('seconds never read as 60', () => {
  assert.equal(positionLabel(59.999, null), '1:00.00');
});

test('with no tempo there is only the time', () => {
  assert.equal(positionLabel(75.25, { bpm: 0 }), '1:15.25');
});

test('a beat step lands on the next beat line, from on it or between two', () => {
  assert.equal(stepBeat(3, 1, TEMPO), 3.5);
  assert.equal(stepBeat(3, -1, TEMPO), 2.5);
  assert.equal(stepBeat(3.2, 1, TEMPO), 3.5);
  assert.equal(stepBeat(3.2, -1, TEMPO), 3);
});

const CUES = [{ at_s: 0, patch: 'U01-1' }, { at_s: 10, patch: 'U13-1' }];

test('moving a cue keeps its patch and the order, rounded to a millisecond', () => {
  assert.deepEqual(movedCue(CUES, 10, 9.990000001, 200), {
    at_s: 9.99, cues: [CUES[0], { at_s: 9.99, patch: 'U13-1' }],
  });
});

test('a cue stays inside the song and never lands on another', () => {
  assert.equal(movedCue(CUES, 10, 999, 200).at_s, 200);
  assert.equal(movedCue(CUES, 0, -0.1, 200), null);
  assert.equal(movedCue(CUES, 10, 0, 200), null);
});

const song = readFileSync(fileURLToPath(new URL('../screens/song.js', import.meta.url)), 'utf8');

test('the popup has the nudge controls, and a pending save is flushed on the way out', () => {
  assert.match(song, /data-patch-nudge="-0\.01"/);
  assert.match(song, /data-patch-nudge="0\.1"/);
  assert.match(song, /beat\(-1, [^)]*previous beat/);
  assert.match(song, /beat\(1, [^)]*next beat/);
  assert.match(song, /data-patch-where/);
  assert.match(song.slice(song.indexOf('return function unmount')), /flushPatchSave\(\)/);
});

if (failures) process.exit(1);
