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
assert.match(css, /\.compact \.stepper-btn \{ width: 46px/);
assert.match(css, /\.p-navbtn \{ min-height: 44px/);
console.log('ok');
