// web/tests/test_speed_ceiling.mjs -- the fastest practice speed is 140%, in one place (2026-12-22).
//
// Paolo: "What if I want to practice a solo a bit faster or a song faster than the original?"
// The Target dropdown stopped at 100% and Faster at 110%. One constant now sets the ceiling for
// the Target and Start dropdowns, the Faster button, both audio engines and the progress
// sparkline. It stays inside the hosted render grid (25-150%), so a loop above 100% still plays
// from a rendered, seam-exact buffer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const { MIN_SPEED_PCT, MAX_SPEED_PCT, rungs } = await import('../ladder.js');
const { SPEED_OPTIONS } = await import('../screens/song-mobile.js');

await test('the ceiling is 140% and the floor 40%', () => {
  assert.equal(MAX_SPEED_PCT, 140);
  assert.equal(MIN_SPEED_PCT, 40);
});

await test('Target and Start can be chosen above 100%, up to the ceiling, by 5', () => {
  assert.equal(SPEED_OPTIONS[0], 10);
  assert.equal(SPEED_OPTIONS.at(-1), MAX_SPEED_PCT);
  for (const pct of [100, 105, 110, 120, 140]) assert.ok(SPEED_OPTIONS.includes(pct), `${pct}`);
  assert.ok(SPEED_OPTIONS.every((v, i) => i === 0 || v - SPEED_OPTIONS[i - 1] === 5));
});

await test('a ladder past 100% climbs to its target like any other', () => {
  assert.deepEqual(rungs({ startSpeed: 100, ladderStep: 10, repsToAdvance: 3, targetSpeed: 130 }), [100, 110, 120, 130]);
});

await test('the Faster button and both engines clamp at the shared ceiling, not a literal', () => {
  const practice = strip(read('../screens/practice.js'));
  assert.match(practice, /function clampSpeed\(v\) \{ return Math\.min\(MAX_SPEED_PCT, Math\.max\(MIN_SPEED_PCT, v\)\); \}/);
  const player = strip(read('../player.js'));
  assert.match(player, /import \{[^}]*MAX_SPEED_PCT[^}]*\} from '\.\/ladder\.js'/);
  assert.doesNotMatch(player, /const MAX_SPEED_PCT/);
  assert.equal((player.match(/Math\.min\(MAX_SPEED_PCT, Math\.max\(MIN_SPEED_PCT, pct\)\)/g) ?? []).length, 2);
});

await test('the progress sparkline has room for the fastest speed', () => {
  const progress = strip(read('../screens/progress.js'));
  assert.match(progress, /min: MIN_SPEED_PCT, max: MAX_SPEED_PCT/);
  assert.doesNotMatch(progress, /max: 110/);
});

await test('the ceiling is inside the hosted render grid, so it still plays from a render', () => {
  const renders = read('../../src/woodshed/hosted/routers/renders.py');
  const [, max] = renders.match(/SPEED_MIN, SPEED_MAX, SPEED_GRID = [\d.]+, ([\d.]+), [\d.]+/);
  assert.ok(MAX_SPEED_PCT <= Number(max));
  assert.equal(MAX_SPEED_PCT % 2.5, 0);
});

if (failures) { console.error(`${failures} failing`); process.exit(1); }
