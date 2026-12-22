// The phone layout is a fixed predicate plus stylesheets; both are pinned here.
// docs/11 B moved the predicate to web/layout.js (one breakpoint: width <= 760 or height <= 500,
// it was width <= 900 for this screen alone) and the practice rules out of mobile.css into
// web/css/practice.css. This test followed both.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isCompact } from '../screens/practice.js';

// portrait phones and a landscape phone are compact...
assert.equal(isCompact(390, 844), true);
assert.equal(isCompact(844, 390), true);
assert.equal(isCompact(760, 1024), true);
// ...a tablet, a laptop and a desktop window are not (they get the wide additions of practice.css).
assert.equal(isCompact(900, 1200), false, 'the old 900px practice-only rule is gone (docs/11 B)');
assert.equal(isCompact(1280, 720), false);
assert.equal(isCompact(1920, 1080), false);

const css = fs.readFileSync(new URL('../css/practice.css', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
assert.match(html, /\/web\/mobile\.css/, 'index.html must load mobile.css');
assert.match(html, /\/web\/css\/practice\.css/, 'index.html must load the practice phone rules');
assert.match(html, /viewport-fit=cover/);
// every practice control keeps a touch-sized target
assert.match(css, /\.p-sheet \.stepper-btn \{ width: 48px/, "transpose stepper is thumb-sized in the settings sheet");
assert.match(css, /\.p-navbtn \{ min-height: 44px/);
console.log('ok');

// the practice screen is one non-scrolling page: a bar, the numbers, and controls pinned below.
// docs/11 D: practice.css is mobile-first, so these are its BASE rules (no .compact, no
// !important); test_practice_layout.mjs pins the wide-screen additions.
assert.match(css, /\.p-meta \{ display: none; \}/, 'the wide header line is not on a phone: .p-bar is the header');
assert.match(css, /\.p-bar-back, \.p-bar-more \{ flex: none; width: 44px; height: 44px;/);
assert.match(css, /\[data-speed-cell\] \.p-big \{ font-size: min\(21vw/, 'speed is sized in vw so it cannot meet the reps');
const practice = fs.readFileSync(new URL('../screens/practice.js', import.meta.url), 'utf8');
assert.match(practice, /data-pick/);
assert.ok(!/data-prev-song|data-next-song/.test(practice), 'the old four-button nav row is gone');
