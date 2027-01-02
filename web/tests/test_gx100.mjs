// web/tests/test_gx100.mjs — #3's test contract (Group N2), run as a plain
// Node script (`node web/tests/test_gx100.mjs`), same house style as
// test_zoom_pan.mjs: pure arithmetic tested directly, DOM/Web-MIDI wiring
// checked as lint-style source assertions (no browser, no MIDI device here).
//
// memoryToIndex/indexToMemory mirror src/woodshed/gx100.py's own functions
// (this file cannot import a Python module -- the same reason timeline.js
// mirrors clock.py) -- tested here against the SAME hardware-verified table
// docs/05-foot-control.md and tests/test_gx100.py both assert, so a drift
// between the two sides shows up as a failure on whichever side has the
// stale number, not a silent disagreement only discovered at the pedal.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MAX_PC, DEFAULT_MEMORY, memoryToIndex, indexToMemory, resolvePatchAt, pickOutput,
} from '../gx100.js';

function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

// ---- memoryToIndex / indexToMemory ----------------------------------------

const TABLE = [['U01-1', 0], ['U01-2', 1], ['U01-4', 3], ['U02-1', 4], ['U32-4', 127]];

test('memoryToIndex matches the hardware-verified table', () => {
  for (const [memory, index] of TABLE) assert.equal(memoryToIndex(memory), index);
});

test('memoryToIndex is case- and whitespace-tolerant, matching the pedal\'s own printed labels', () => {
  assert.equal(memoryToIndex('u01-1'), 0);
  assert.equal(memoryToIndex('  U01-1  '), 0);
});

test('indexToMemory is the exact inverse, across the whole reachable range', () => {
  for (let index = 0; index <= MAX_PC; index++) {
    assert.equal(memoryToIndex(indexToMemory(index)), index);
  }
});

test('memoryToIndex throws for anything a bare Program Change cannot reach', () => {
  for (const bad of ['U33-1', 'U50-4', 'P01-1', 'not-a-memory', 'U01-5', 'U00-1', '']) {
    assert.throws(() => memoryToIndex(bad), /reach|GX-100 memory/);
  }
});

test('indexToMemory throws outside 0-127', () => {
  for (const bad of [-1, 128, 300]) assert.throws(() => indexToMemory(bad));
});

// ---- resolvePatchAt --------------------------------------------------------

test('resolvePatchAt is the last entry with at_s <= target', () => {
  const changes = [{ at_s: 0, patch: 'U01-1' }, { at_s: 88, patch: 'U02-3' }];
  assert.equal(resolvePatchAt(changes, 0), 'U01-1');
  assert.equal(resolvePatchAt(changes, 50), 'U01-1');
  assert.equal(resolvePatchAt(changes, 88), 'U02-3');
  assert.equal(resolvePatchAt(changes, 200), 'U02-3');
});

test('resolvePatchAt falls back to DEFAULT_MEMORY when empty or nothing qualifies', () => {
  assert.equal(resolvePatchAt([], 10), DEFAULT_MEMORY);
  assert.equal(resolvePatchAt([{ at_s: 10, patch: 'U02-1' }], 5), DEFAULT_MEMORY);
});

test('resolvePatchAt does not assume the list is pre-sorted', () => {
  const changes = [{ at_s: 88, patch: 'U02-3' }, { at_s: 0, patch: 'U01-1' }];
  assert.equal(resolvePatchAt(changes, 50), 'U01-1');
});

// ---- pickOutput ------------------------------------------------------------
// Found live 2026-09-12, Paolo: "First run" is supposed to play through U30-1
// HI-GAIN LEAD "but it has switched to the 25-4 LOOPER -1OCT instead". It had
// not switched to anything -- SysEx CurrentPatchNum read 99 (U25-4), exactly
// where the pedal had been left, while the app believed it had sent PC 116.
// `midi_output: ""` meant "the first available output port", and on this
// machine that is never the pedal. MEASURED with mido, same day, same session:
const OUTPUTS_HERE = ['Microsoft GS Wavetable Synth 0', 'GX-100 1', 'GX-100 DAW CTRL 2']
  .map((name) => ({ name }));

test('an unset midi_output picks the pedal, not whatever Windows enumerates first', () => {
  assert.equal(pickOutput(OUTPUTS_HERE, '').name, 'GX-100 1');
});

test('an unset midi_output prefers the pedal\'s own port over its DAW CTRL port', () => {
  const dawFirst = [{ name: 'GX-100 DAW CTRL 2' }, { name: 'GX-100 1' }];
  assert.equal(pickOutput(dawFirst, '').name, 'GX-100 1');
});

test('an unset midi_output still falls back to the first output when nothing looks like the pedal', () => {
  const noPedal = [{ name: 'Some Other Interface' }, { name: 'And Another' }];
  assert.equal(pickOutput(noPedal, '').name, 'Some Other Interface');
  assert.equal(pickOutput([], ''), null);
});

test('an explicit midi_output wins, and matching nothing sends nowhere rather than to some other device', () => {
  assert.equal(pickOutput(OUTPUTS_HERE, 'daw ctrl').name, 'GX-100 DAW CTRL 2');
  assert.equal(pickOutput(OUTPUTS_HERE, 'wavetable').name, 'Microsoft GS Wavetable Synth 0');
  assert.equal(pickOutput(OUTPUTS_HERE, 'no such port'), null);
});

// ---- sending: lint-style, no Web MIDI device to actually drive here -------

const gx100JsPath = fileURLToPath(new URL('../gx100.js', import.meta.url));
const src = readFileSync(gx100JsPath, 'utf8');

test('never constructs or sends a Bank Select message -- the pair that wedged the physical unit', () => {
  assert.ok(!/0xB0|0xb0/.test(src), 'no Control Change status byte should appear in this file at all');
  assert.ok(!/CC ?#? ?0\b/i.test(src) || /never/i.test(src), 'no code path should construct CC#0/CC#32');
});

test('sendProgramChange is gated on config.gx100.send_program_changes', () => {
  const match = src.match(/export async function sendProgramChange\([\s\S]*?\n\}/);
  assert.ok(match, 'sendProgramChange not found in gx100.js -- has it been renamed?');
  assert.ok(/send_program_changes/.test(match[0]), 'the toggle must be checked inside the one function that actually sends');
});

test('sendProgramChange range-checks the memory before sending -- never clamps or wraps', () => {
  const match = src.match(/export async function sendProgramChange\([\s\S]*?\n\}/);
  assert.ok(match[0].includes('memoryToIndex('), 'sendProgramChange must resolve through memoryToIndex, which refuses an unreachable memory');
});

test('findOutput resolves the port through pickOutput, not through outputs[0]', () => {
  const match = src.match(/function findOutput\(\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'findOutput not found in gx100.js -- has it been renamed?');
  assert.ok(match[0].includes('pickOutput('), 'the port choice must go through the tested pure function');
  assert.ok(!/outputs\[0\]/.test(match[0]), 'never fall back to the first enumerated output inline -- that is the bug found live 2026-09-12');
});

test('the chosen output port is logged, so a wrong one is visible instead of silent', () => {
  const match = src.match(/function findOutput\(\) \{[\s\S]*?\n\}/);
  assert.ok(/console\.(info|log|warn)/.test(match[0]), 'name the port once: a Program Change going to the wrong device makes no sound and no error');
});

// ---- wiring into both load paths (#3's own ask: auto-apply on section AND
// song load) -- lint-style, same reason as above: no DOM to actually drive
// a section load through here ---------------------------------------------

const songJsPath = fileURLToPath(new URL('../screens/song.js', import.meta.url));
const songSrc = readFileSync(songJsPath, 'utf8');
const practiceJsPath = fileURLToPath(new URL('../screens/practice.js', import.meta.url));
const practiceSrc = readFileSync(practiceJsPath, 'utf8');

test('song.js\'s preview load resolves and sends the applicable patch', () => {
  assert.ok(/import\s*\{[^}]*\bsendProgramChange\b[^}]*\}\s*from\s*['"]\.\.\/gx100\.js['"]/.test(songSrc));
  const match = songSrc.match(/async function playPreview\(\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'playPreview not found in song.js -- has it been renamed?');
  assert.ok(match[0].includes('applyPatchAt('), 'playPreview must resolve then send the patch for the section it just loaded (via applyPatchAt)');
});

// Found live 2026-09-11, Paolo: "the playhead crossing a program change dot
// does not change the selected patch" -- playPreview only ever applied the
// patch covering the section's/preview's own START, once, at load; nothing
// re-resolved it as the (cosmetic-estimate) playhead actually moved past a
// later entry. applyPatchAt (de-duped against activePatchMemory, so a
// steady position doesn't resend every frame) plus a call to it from every
// playheadTick frame is the fix -- lint-style, same reason as the rest of
// this file: no DOM/rAF loop to actually drive here.
test('applyPatchAt resolves through resolvePatchAt and de-dupes against activePatchMemory before sending', () => {
  const match = songSrc.match(/function applyPatchAt\(atS\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'applyPatchAt not found in song.js -- has it been renamed?');
  assert.ok(match[0].includes('resolvePatchAt(patchChanges, atS)'), 'applyPatchAt must resolve the memory for atS against the song\'s own patch_changes timeline');
  assert.ok(/if\s*\(\s*memory\s*===\s*activePatchMemory\s*\)\s*return/.test(match[0]), 'applyPatchAt must skip re-sending when the resolved memory has not changed');
  assert.ok(match[0].includes('sendProgramChange('), 'applyPatchAt must actually send once the memory has changed');
});

test('playheadTick re-resolves the patch every frame, so a dot the playhead plays past mid-loop/mid-preview fires too', () => {
  const match = songSrc.match(/function playheadTick\(ts\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'playheadTick not found in song.js -- has it been renamed?');
  assert.ok(match[0].includes('applyPatchAt(playheadSourceS)'), 'playheadTick must call applyPatchAt(playheadSourceS) so crossing a dot mid-playback actually sends the new patch');
});

test('activePatchMemory is reset on a real stop (onPreviewEnded) and on pause, so the next playPreview always sends fresh', () => {
  const endedMatch = songSrc.match(/function onPreviewEnded\(\) \{[\s\S]*?\n  \}/);
  assert.ok(endedMatch, 'onPreviewEnded not found in song.js -- has it been renamed?');
  assert.ok(endedMatch[0].includes('activePatchMemory = null'), 'onPreviewEnded must reset activePatchMemory');

  const toggleMatch = songSrc.match(/function togglePreviewPlaying\(\) \{[\s\S]*?\n  \}/);
  assert.ok(toggleMatch, 'togglePreviewPlaying not found in song.js -- has it been renamed?');
  assert.ok(toggleMatch[0].includes('activePatchMemory = null'), 'togglePreviewPlaying\'s pause branch must reset activePatchMemory');
});

test('practice.js\'s section load resolves and sends the applicable patch', () => {
  assert.ok(/import\s*\{[^}]*\bsendProgramChange\b[^}]*\}\s*from\s*['"]\.\.\/gx100\.js['"]/.test(practiceSrc));
  const match = practiceSrc.match(/function applyPatchAt\(atS\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'applyPatchAt not found in practice.js -- has it been renamed?');
  assert.ok(match[0].includes('resolvePatchAt(payload.patch_changes, atS)'), 'applyPatchAt must resolve the memory for atS against the song\'s own patch_changes timeline');
  assert.ok(match[0].includes('sendProgramChange('), 'applyPatchAt must actually send once the memory has changed');
});

// Found live 2026-09-26, for-my-grana/whole-song: five patch_changes across
// the whole recording, and only the first ever reached the pedal --
// practice.js used to resolve/send ONCE, at mount, at the section's own
// start_s. A `full_song` section covers the entire song and can legitimately
// cross several entries as it loops; song.js's own playheadTick already had
// to solve this (test above), practice.js's tick() did not.
//
// Found live AGAIN the same day, for-my-grana/46b90340: the fix above added
// the call but not the conversion -- `elapsed` is playback time (CLAUDE.md's
// two clocks), `patch_changes` is keyed in source time, and tick() was
// adding them directly. Correct at 100% (the two clocks coincide there),
// wrong below it -- a patch near a section's end fired partway through
// instead, worse the slower the section played. `loopDurationPlayback()`
// already divides a source duration by the speed ratio to get a playback
// duration; going the other way (playback elapsed -> source elapsed) means
// multiplying by that same ratio.
//
// Since 2026-09-26 there is no conversion left here to get wrong: the engine
// reports SOURCE seconds (sourcePosition()), the clock patch_changes is in.
test('practice.js\'s tick() re-resolves the patch every frame while playing, from the engine\'s SOURCE position', () => {
  const match = practiceSrc.match(/function tick\(ts\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'tick not found in practice.js -- has it been renamed?');
  assert.ok(match[0].includes('engine.sourcePosition()'), 'tick() should read the engine\'s source-seconds position');
  assert.ok(
    /applyPatchAt\(patchPosition\(s, audibleSpeedPct\(\), section\)\)/.test(match[0]),
    'tick() must resolve the patch from the source position through patchPosition (the send-early lead, '
      + 'clamped to the section; see test_bridge_client.mjs)',
  );
  assert.ok(!match[0].includes('loopDurationPlayback'), 'no playback-time position arithmetic belongs in tick()');
});

// Hosted (docs/09 task 5.5): `POST /api/patch-change` is gone; the lane's cues are the user's own
// `PUT /songs/{id}/cues`, and savePatchChanges is the ONE function that writes them.
test('the patch-change lane commits through one hosted write path (PUT /songs/{id}/cues)', () => {
  assert.ok(!songSrc.includes("'/api/patch-change'"), 'the local-only endpoint must not come back');
  const writes = songSrc.match(/put\(base, \{ cues:/g) || [];
  assert.equal(writes.length, 1, 'exactly one place writes the cue list');
  assert.ok(/async function savePatchChanges\(next\)/.test(songSrc));
  // one caller, so that a nudge, a change and a delete are saved in order
  assert.equal((songSrc.match(/await savePatchChanges\(/g) || []).length, 1, 'only commitPatchChanges saves');
  assert.match(songSrc, /function commitPatchChanges[\s\S]*?await savePatchChanges\(/);
  assert.equal((songSrc.match(/const done = commitPatchChanges\(/g) || []).length, 2, 'upsert and delete both commit');
});

test('the document-level "click elsewhere closes the popup" listener is removed on unmount', () => {
  // FOUND BY REVIEW: every mount() of the song screen adds a fresh
  // document.addEventListener('pointerdown', closePatchPopup) -- leaving
  // it unremoved accumulates one listener per visit to a song page,
  // each one still live and calling into a torn-down screen's closure.
  assert.ok(
    songSrc.includes("document.addEventListener('pointerdown', closePatchPopup)"),
    'the listener itself should still be wired -- this test only guards its cleanup',
  );
  const match = songSrc.match(/return function unmount\(\) \{[\s\S]*?\n  \};/);
  assert.ok(match, 'unmount not found in song.js -- has it been restructured?');
  assert.ok(
    match[0].includes("document.removeEventListener('pointerdown', closePatchPopup)"),
    'unmount must remove the document-level popup-close listener',
  );
});
