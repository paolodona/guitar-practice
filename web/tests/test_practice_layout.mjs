// web/tests/test_practice_layout.mjs -- one practice screen for every width (docs/11 D).
//
// Before: a desktop got a fixed 1920x1080 artboard, inline-styled and scaled with a CSS
// transform; a phone got the same markup overridden back into a fluid page by `.compact ...
// !important` rules, several of them position-based (`.p-hero > div:nth-child(2)`). Two layouts
// in one file, and an inline style beat every rule that tried to change it.
//
// Now: one fluid layout. web/css/practice.css is mobile-first -- its base rules ARE the phone
// layout -- and a wide screen only adds rules under WIDE_QUERY (the numbers grow with clamp(),
// the ring and the transpose/metronome cluster appear, the waveform gets taller). This reads the
// source and the stylesheet, like test_mobile_layout.mjs: mount() wants a real DOM.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WIDE_QUERY } from '../layout.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const src = read('../screens/practice.js');
const css = read('../css/practice.css').replace(/\/\*[\s\S]*?\*\//g, '');
const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

/** The rules outside any @media block (the phone base), and the body of the WIDE_QUERY block. */
function split(text) {
  const at = text.indexOf(`@media ${WIDE_QUERY}`);
  assert.ok(at !== -1, 'practice.css has a WIDE_QUERY block');
  let depth = 0; let i = text.indexOf('{', at); const open = i;
  for (; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) break;
  }
  return { base: text.slice(0, at) + text.slice(i + 1), wide: text.slice(open + 1, i) };
}

test('no artboard: no 1920x1080 box, no transform scaling, no resize-to-scale', () => {
  assert.ok(!/1920px|1080px/.test(code), 'no fixed artboard size');
  assert.ok(!/scale\(/.test(code), 'no transform: scale()');
  assert.ok(!/applyScale/.test(code), 'applyScale is gone');
  assert.ok(!/translate\(-50%,-50%\)/.test(code), 'no centring transform');
});

test('no injected stylesheet: the screen is styled by web/css/practice.css alone', () => {
  assert.ok(!/ensureStyle|createElement\('style'\)|STYLE_ID/.test(code));
});

test('the template carries no wide-window pixel sizes inline', () => {
  assert.ok(!/font-size:\s*(?:[3-9]\d|\d{3})px/.test(code), 'no inline font-size of 30px or more');
  assert.ok(!/padding:\s*68px 80px|height:\s*186px|height:\s*104px/.test(code));
});

test('practice.css is mobile-first: no !important, no position-based selector, no .compact', () => {
  assert.ok(!/!important/.test(css));
  assert.ok(!/nth-child|nth-of-type/.test(css));
  assert.ok(!/\.compact\b/.test(css), 'the layout is a media query, not a class a script sets');
  for (const m of css.matchAll(/@media\s*([^{]+)\{/g)) {
    const q = m[1].trim();
    assert.ok(q === WIDE_QUERY || q === '(max-height: 500px) and (orientation: landscape)', `unexpected query ${q}`);
  }
});

test('phone base: today\'s phone layout (bar, numbers sized in vw, no ring, controls grid)', () => {
  const { base } = split(css);
  assert.match(base, /\.p-meta \{ display: none; \}/, 'the wide header line is not on a phone');
  assert.match(base, /\.p-ring \{ display: none; \}/);
  assert.match(base, /\.p-help-btn \{ display: none;/, 'no keyboard on a phone');
  assert.match(base, /\[data-speed-cell\] \.p-big \{ font-size: min\(21vw, 92px\);/);
  assert.match(base, /\[data-reps-val\] \{ font-size: min\(17vw, 76px\);/);
  assert.match(base, /\.p-foot \{ display: grid; grid-template-columns: repeat\(4, 1fr\);/);
  assert.match(base, /\.p-foot \[data-chip="play_pause"\] \{ grid-column: 1 \/ -1; order: 1;/);
  assert.match(base, /\[data-patch-lane\] \{[^}]*display: none/, 'no patch lane on a phone');
});

test('wide screens add room: clamp()ed numbers, the ring, the control cluster, a taller waveform', () => {
  const { wide } = split(css);
  assert.match(wide, /\[data-speed-cell\] \.p-big, \[data-reps-val\] \{ font-size: clamp\(/);
  assert.match(wide, /\.p-ring \{ display: flex;/);
  assert.match(wide, /\.p-meta \{ display: flex;/);
  assert.match(wide, /\.p-help-btn \{ display: inline-flex;/);
  assert.match(wide, /\.p-wave \{ height: clamp\(/);
  assert.match(wide, /\.p-foot \{ display: flex;/);
});

test('the status bar: a fading pill on a phone, a bar sliding up on a wide screen, never display:none', () => {
  const { base, wide } = split(css);
  assert.match(base, /\.status-bar \{[^}]*opacity: 0;[^}]*transition: opacity/);
  assert.match(base, /\.status-bar\.shown \{ opacity: 1; \}/);
  assert.match(wide, /\.status-bar \{[^}]*transform: translateY\(100%\);[^}]*transition: transform/);
  assert.match(wide, /\.status-bar\.shown \{ transform: none; \}/);
  assert.ok(!/\.status-bar[^{]*\{[^}]*display:\s*none/.test(css));
  // one class, set by renderStatusBar; no inline transform from script any more
  assert.match(src, /statusBarEl\.classList\.toggle\('shown', !!text\)/);
  assert.ok(!/statusBarEl\.style\.transform/.test(code));
});

test('one top bar on every width: back, section picker, ? Shortcuts, settings', () => {
  const bar = src.slice(src.indexOf('<div class="p-bar">'), src.indexOf('<div class="p-meta">'));
  assert.match(bar, /class="p-bar-back" href="#\/song\//);
  assert.match(bar, /data-pick/);
  assert.match(bar, /data-help-btn[\s\S]*>\? Shortcuts<\/button>/);
  assert.match(bar, /data-settings/);
});

test('the settings sheet also lists the shortcuts, through the help action', () => {
  assert.match(src, /data-sheet-help/);
  assert.match(code, /querySelector\('\[data-sheet-help\]'\)[\s\S]{0,200}dispatch\('help', 'ui'\)/);
});

test('every hook the screen and its tests select on is still in the template', () => {
  for (const hook of ['data-bar-state', 'data-breadcrumb', 'data-tuning-caption',
    'data-guitar-toggle', 'data-metronome-toggle', 'data-metronome-control', 'data-metronome-label',
    'data-speed-cell', 'data-speed-sub', 'data-reps-val', 'data-reps-sub', 'data-ring-arc',
    'data-ring-pct', 'data-next-rung', 'data-cap-start', 'data-cap-mid', 'data-cap-end',
    'data-wave-host', 'data-wave-svg', 'data-grid-canvas', 'data-playhead', 'data-playhead-cap',
    'data-patch-lane', 'data-foot', 'data-midi-status', 'data-device-notice', 'data-help-btn',
    'data-status-bar', 'data-status-text', 'data-status-track', 'data-help-overlay', 'data-help-body',
    'data-pick', 'data-settings']) {
    assert.ok(src.includes(hook), `${hook} is gone`);
  }
});

test('the copy that depends on the layout is redrawn when the window crosses the breakpoint', () => {
  assert.match(code, /window\.addEventListener\('resize', onLayoutChange\)/);
  assert.match(code, /window\.removeEventListener\('resize', onLayoutChange\)/);
});

const { tuningCaption, songLinkLabel } = await import('../screens/practice.js');

test('no transpose stepper on the practice screen: it is the song\'s, set on the song page (2026-12-22)', () => {
  for (const gone of ['data-shift-minus', 'data-shift-plus', 'data-shift-val']) {
    assert.ok(!src.includes(gone), `${gone} is gone from practice.js`);
  }
  assert.match(src, /data-tuning-caption/, 'the current transpose is still shown, read-only');
});

test('tuningCaption: names the recording\'s tuning when there is one, and says Transposed', () => {
  assert.equal(tuningCaption('E', 0), 'TUNING E · NOT TRANSPOSED');
  assert.equal(tuningCaption('Eb', 2), 'TUNING EB · TRANSPOSED +2');
  assert.equal(tuningCaption('E', -1), 'TUNING E · TRANSPOSED -1');
});

test('tuningCaption: a recording with no tuning (it is optional) does not break the screen', () => {
  assert.equal(tuningCaption(null, 0), 'NOT TRANSPOSED');
  assert.equal(tuningCaption(undefined, 3), 'TRANSPOSED +3');
  assert.equal(tuningCaption('', -2), 'TRANSPOSED -2');
});

test('the song link drops a missing artist instead of printing "null" (2026-12-22)', () => {
  assert.equal(songLinkLabel('Tutti in Fila', null), 'Tutti in Fila');
  assert.equal(songLinkLabel('Tutti in Fila', ''), 'Tutti in Fila');
  assert.equal(songLinkLabel('Snow', 'Red Hot Chili Peppers'), 'Snow \u00b7 Red Hot Chili Peppers');
  assert.match(code, /\$\{escapeHtml\(songLinkLabel\(payload\.title, payload\.artist\)\)\}/);
});

test('the bar title grows with its name on a wide screen: no fixed height to squeeze the two lines together (2026-12-22)', () => {
  const { base, wide } = split(css);
  assert.match(base, /\.p-bar-title \{[^}]*min-height: 44px/, 'still a 44px tap target');
  assert.ok(!/\.p-bar-title \{[^}]*[^-]height: 44px/.test(base), 'no fixed height');
  assert.match(base, /\.p-bar-name \{[^}]*flex: none/, 'the name is never shrunk under its line height');
  assert.match(base, /\.p-bar-sub \{[^}]*flex: none/);
  assert.ok(!/\.p-bar-title \{[^}]*[^-]height:/.test(wide));
});

if (failures) process.exit(1);
