// web/tests/test_layout.mjs — docs/11 B: ONE phone breakpoint for every screen.
//
// Before: the practice screen went compact at width <= 900 (or height <= 500), every other screen
// at a CSS max-width of 760px, so a 800px-wide window got a phone practice screen and a desktop
// dashboard. Now web/layout.js owns the rule (width <= 760, or a landscape phone's height <= 500),
// practice.js's isCompact and song-mobile.js's isPhone are that one predicate, and every media
// query in the app's stylesheets spells the same numbers.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PHONE_MAX_PX, PHONE_MAX_HEIGHT_PX, PHONE_QUERY, WIDE_QUERY, isPhoneSize, isCompact, isPhone,
} from '../layout.js';
import { isCompact as practiceIsCompact } from '../screens/practice.js';
import { isPhone as songIsPhone, PHONE_QUERY as SONG_PHONE_QUERY } from '../screens/song-mobile.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

test('the numbers: 760 wide, 500 high', () => {
  assert.equal(PHONE_MAX_PX, 760);
  assert.equal(PHONE_MAX_HEIGHT_PX, 500);
  assert.equal(PHONE_QUERY, '(max-width: 760px), (max-height: 500px)');
  assert.equal(WIDE_QUERY, '(min-width: 761px) and (min-height: 501px)');
});

test('portrait phones and landscape phones are phones; tablets, laptops and desktops are not', () => {
  assert.equal(isPhoneSize(390, 844), true);
  assert.equal(isPhoneSize(760, 1000), true);
  assert.equal(isPhoneSize(844, 390), true, 'a landscape phone, by its height');
  assert.equal(isPhoneSize(761, 900), false);
  assert.equal(isPhoneSize(900, 1200), false, 'a portrait tablet is no longer compact (was: width <= 900)');
  assert.equal(isPhoneSize(1280, 720), false);
  assert.equal(isPhoneSize(1920, 1080), false);
  assert.equal(isPhoneSize(1280, 500), true);
  assert.equal(isPhoneSize(1280, 501), false);
});

test('practice.js isCompact and song-mobile.js isPhone are the shared predicate, not copies', () => {
  assert.equal(practiceIsCompact, isCompact);
  for (const [w, h] of [[390, 844], [844, 390], [900, 1200], [1920, 1080]]) assert.equal(isCompact(w, h), isPhoneSize(w, h));
  assert.equal(songIsPhone, isPhone);
  assert.equal(SONG_PHONE_QUERY, PHONE_QUERY);
  assert.ok(!/w <= 900/.test(read('../screens/practice.js')), 'the old 900px rule is gone');
  assert.ok(!/window\.matchMedia\('\(max-width/.test(read('../screens/song-mobile.js')));
});

test('isPhone() is false without a window (node) and asks matchMedia with PHONE_QUERY when there is one', () => {
  assert.equal(isPhone(), false);
  const seen = [];
  globalThis.window = { matchMedia: (q) => { seen.push(q); return { matches: true }; }, innerWidth: 1920, innerHeight: 1080 };
  try {
    assert.equal(isPhone(), true);
    assert.deepEqual(seen, [PHONE_QUERY]);
    globalThis.window = { innerWidth: 390, innerHeight: 844 }; // no matchMedia: fall back to the size
    assert.equal(isPhone(), true);
    globalThis.window = { innerWidth: 1280, innerHeight: 800 };
    assert.equal(isPhone(), false);
  } finally {
    delete globalThis.window;
  }
});

test('every media query in the app stylesheets uses the one breakpoint', () => {
  const files = ['../ui.css', '../mobile.css',
    ...readdirSync(fileURLToPath(new URL('../css/', import.meta.url))).filter((f) => f.endsWith('.css')).map((f) => `../css/${f}`)];
  assert.ok(files.length >= 5, `ui.css, mobile.css and the css/ files: ${files}`);
  let queries = 0;
  for (const f of files) {
    const css = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/@media\s*([^{]+)\{/g)) {
      const q = m[1].trim();
      queries += 1;
      const widths = [...q.matchAll(/(max|min)-(width|height):\s*(\d+)px/g)];
      for (const [, kind, dim, px] of widths) {
        const n = Number(px);
        if (dim === 'width') assert.equal(n, kind === 'max' ? 760 : 761, `${f}: ${q}`);
        else assert.equal(n, kind === 'max' ? 500 : 501, `${f}: ${q}`);
      }
      if (/max-width/.test(q)) assert.equal(q, PHONE_QUERY, `${f}: a phone query must be the whole PHONE_QUERY`);
      if (/min-width/.test(q)) assert.equal(q, WIDE_QUERY, `${f}: a wide query must be the whole WIDE_QUERY`);
    }
  }
  assert.ok(queries > 0);
});

if (failures) process.exitCode = 1;
