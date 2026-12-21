// The phone layout is a fixed predicate plus a stylesheet; both are pinned here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isCompact } from '../screens/practice.js';

// portrait phones, a landscape phone, and a small tablet column are compact...
assert.equal(isCompact(390, 844), true);
assert.equal(isCompact(844, 390), true);
assert.equal(isCompact(900, 1200), true);
// ...a laptop and a desktop window are not (the 1920x1080 artboard still applies).
assert.equal(isCompact(1280, 720), false);
assert.equal(isCompact(1920, 1080), false);

const css = fs.readFileSync(new URL('../mobile.css', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
assert.match(html, /\/web\/mobile\.css/, 'index.html must load mobile.css');
assert.match(html, /viewport-fit=cover/);
// every practice control keeps a touch-sized target
assert.match(css, /\.p-sheet \.stepper-btn \{ width: 48px/, "transpose stepper is thumb-sized in the settings sheet");
assert.match(css, /\.p-navbtn \{ min-height: 44px/);
console.log('ok');

// the practice screen is one non-scrolling page: a bar, the numbers, and controls pinned below
assert.match(css, /\.compact \.p-head \{ display: none !important; \}/, 'the desktop header is replaced by .p-bar on a phone');
assert.match(css, /\.p-bar-back, \.p-bar-more \{ flex: none; width: 44px; height: 44px;/);
assert.match(css, /\[data-speed-cell\] \.p-big \{ font-size: min\(21vw/, 'speed is sized in vw so it cannot meet the reps');
const practice = fs.readFileSync(new URL('../screens/practice.js', import.meta.url), 'utf8');
assert.match(practice, /data-pick/);
assert.ok(!/data-prev-song|data-next-song/.test(practice), 'the old four-button nav row is gone');
