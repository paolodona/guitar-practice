// web/tests/test_practice_progress.mjs — the practice screen draws the
// ring, the playhead and the "Lead-in" label from ONE number, the engine's
// sourcePosition(), through progressAt(). It used to keep its own
// `elapsed`/`cosmeticPreRoll`/`cosmeticLoopDur` estimate, reset by hand in
// six places, and at least nine live bugs were that estimate disagreeing
// with the engine (the last: for-my-grana/46b90340, 2026-09-26, a lead-in
// the render didn't have).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { progressAt } from '../screens/practice.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

const THEME = { start_s: 0, end_s: 19.459948632997612 };
const SOLO = { start_s: 60, end_s: 90 };

test('a section at t=0 moves from its very first frame (for-my-grana/46b90340)', () => {
  assert.deepEqual(progressAt(0, THEME), { p: 0, leadIn: false });
  assert.ok(progressAt(0.5, THEME).p > 0);
});

test('the playhead reaches the right edge exactly at the section end', () => {
  assert.equal(progressAt(THEME.end_s, THEME).p, 1);
  assert.equal(progressAt(75, SOLO).p, 0.5);
});

test('before start_s is the lead-in, held at 0', () => {
  assert.deepEqual(progressAt(58, SOLO), { p: 0, leadIn: true });
});

test('never overshoots, and a degenerate span never divides by zero', () => {
  assert.equal(progressAt(95, SOLO).p, 1);
  assert.deepEqual(progressAt(60, { start_s: 60, end_s: 60 }), { p: 0, leadIn: false });
});

test('the screen keeps no position clock of its own', () => {
  const src = readFileSync(fileURLToPath(new URL('../screens/practice.js', import.meta.url)), 'utf8');
  for (const gone of ['elapsed', 'cosmeticPreRoll', 'cosmeticLoopDur', 'beginLap', 'lastTs']) {
    assert.ok(!new RegExp(`\\b${gone}\\b`).test(src.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')),
      `${gone} is back -- draw from engine.sourcePosition() instead`);
  }
});

test('mount warms the starting rung, so the first play rarely needs the live stretcher', () => {
  const src = readFileSync(fileURLToPath(new URL('../screens/practice.js', import.meta.url)), 'utf8');
  assert.ok(
    src.includes('fetch(`${renderUrl(sectionLoadParams(), speedPct, shift)}&warm=1`)'),
    'mount() should ask the server to build the render it is about to want',
  );
});

process.exit(failures === 0 ? 0 : 1);
