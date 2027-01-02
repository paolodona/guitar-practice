// web/tests/test_patch_tooltip.mjs — the practice screen's patch dots say the patch's name.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { patchTitle } from '../gx100.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

const CHANGE = { at_s: 12.345, patch: 'U13-1' };

test('the title names the patch after its bank and slot', () => {
  assert.equal(patchTitle(CHANGE, new Map([['U13-1', 'RS LEAD']])), 'U13-1 — RS LEAD at 12.35s');
});

test('with no name known it is the bank and slot alone', () => {
  assert.equal(patchTitle(CHANGE, new Map()), 'U13-1 at 12.35s');
  assert.equal(patchTitle(CHANGE, new Map([['U13-1', '']])), 'U13-1 at 12.35s');
});

const src = readFileSync(fileURLToPath(new URL('../screens/practice.js', import.meta.url)), 'utf8');

test('the practice screen asks the device for names and titles its dots with them', () => {
  assert.match(src, /await listPatches\(\)/);
  assert.match(src, /escapeHtml\(patchTitle\(c, patchNames\)\)/);
});

const songSrc = readFileSync(fileURLToPath(new URL('../screens/song.js', import.meta.url)), 'utf8');

test('the song screen titles its dots the same way, once the names arrive', () => {
  assert.match(songSrc, /escapeHtml\(patchTitle\(c, names\)\)/);
  assert.match(songSrc, /function loadTooltipNames\(/);
});

test('a failed read of the names is not remembered as an empty list', () => {
  assert.match(songSrc, /if \(!out\.ok\) return patchNames \?\?/);
});

if (failures) process.exit(1);
