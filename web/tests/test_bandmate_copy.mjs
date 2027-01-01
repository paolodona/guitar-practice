// web/tests/test_bandmate_copy.mjs — docs/11 A, "Quick fixes for bandmates": the copy and the
// small dashboard behaviours a bandmate (not only the owner) meets first.
//
//  * a tuning is OPTIONAL when creating a setlist or adding a song ("No tuning / not sure", and
//    nothing is sent for it -- the API already takes a missing tuning);
//  * a member sees "Only <owner> can add songs to this setlist." where the add-song form would be;
//  * Devices is a primary pill only with a device; otherwise a small link beside Sign out (the
//    route stays routable: it is how the first device gets paired);
//  * the words: Transpose (not Shift), Up to speed (not Readiness), Undo rep / Mark clean,
//    "getting rusty" (not cold), "No recording yet" (not needs audio / bind), one app name.
//
// mount() needs a DOM; the helpers it draws with are run, and the rest is read from source.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NO_TUNING_LABEL, tuningSelectHtml, setlistCreateBody, songUploadFields, ownerOnlyText, devicesLinkHtml,
} from '../screens/dashboard.js';
import { ACTIONS } from '../actions.js';
import { OVERRIDE_LABELS } from '../overrides.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

// ---- tuning optional ---------------------------------------------------------------------
test('the tuning dropdown is not required and defaults to "No tuning / not sure" (value "")', () => {
  const html = tuningSelectHtml(200, 'Tuning');
  assert.ok(!/\brequired\b/.test(html), 'a tuning must never be required');
  assert.ok(!/disabled/.test(html), 'the empty choice is a real, selectable option');
  assert.match(html, new RegExp(`<option value="" selected>${NO_TUNING_LABEL}</option>`));
  assert.match(html, /<option value="Eb standard">Eb standard<\/option>/);
  assert.equal(NO_TUNING_LABEL, 'No tuning / not sure');
});

test('creating a setlist without a tuning sends no tuning at all', () => {
  assert.deepEqual(setlistCreateBody('Singers', ''), { name: 'Singers' });
  assert.deepEqual(setlistCreateBody('Band', 'Eb standard'), { name: 'Band', tuning: 'Eb standard' });
});

test('adding a song without a tuning sends no recording_tuning field', () => {
  assert.deepEqual(songUploadFields({ title: 'Snow', artist: '', tuning: '' }), [['title', 'Snow'], ['artist', '']]);
  assert.deepEqual(songUploadFields({ title: 'Snow', artist: 'X', tuning: 'D standard' }),
    [['title', 'Snow'], ['artist', 'X'], ['recording_tuning', 'D standard']]);
});

test('neither dashboard form gates its submit on a tuning', () => {
  const src = read('../screens/dashboard.js');
  assert.ok(!/!tuning\)/.test(src), 'no "|| !tuning) return" left');
  assert.ok(!/data-tuning required/.test(src));
  assert.ok(src.includes("setlistCreateBody(name, tuning)"));
  assert.ok(src.includes('songUploadFields({ title, artist, tuning })'));
});

// ---- members -------------------------------------------------------------------------------
test('a member is told who can add songs, by name', () => {
  assert.equal(ownerOnlyText({ owner: { id: 'u1', display_name: 'Paolo' } }), 'Only Paolo can add songs to this setlist.');
  assert.equal(ownerOnlyText({}), 'Only the owner can add songs to this setlist.');
  assert.equal(ownerOnlyText(null), 'Only the owner can add songs to this setlist.');
  const src = read('../screens/dashboard.js');
  assert.ok(/canEdit \? '' : `<div class="d-owner-only" data-owner-only/.test(src), 'shown only when not the owner');
});

// ---- devices -------------------------------------------------------------------------------
test('Devices: a pill only with the capability, a small link otherwise; one data-devices-link either way', () => {
  assert.match(devicesLinkHtml(true), /class="pill" data-devices-link/);
  assert.match(devicesLinkHtml(false), /class="link-btn d-devices-small" data-devices-link/);
  for (const html of [devicesLinkHtml(true), devicesLinkHtml(false)]) assert.match(html, /href="#\/devices"/);
  const src = read('../screens/dashboard.js');
  assert.ok(src.includes("const devicesEnabled = capabilities().devices === true;"));
  assert.ok(src.includes("${devicesEnabled ? devicesLinkHtml(true) : ''}"));
  assert.ok(src.includes("${devicesEnabled ? '' : devicesLinkHtml(false)}"));
  const css = read('../css/dashboard.css'); // moved out of mobile.css (docs/11 B)
  assert.ok(!/\[data-devices-link\][^{]*\{[^}]*display:\s*none/.test(css), 'the phone menu must show Devices, not hide it');
});

// ---- words ---------------------------------------------------------------------------------
test('the action table says Undo rep and Mark clean (the keys are unchanged)', () => {
  assert.equal(ACTIONS.retract_rep.label, 'Undo rep');
  assert.equal(ACTIONS.confirm_clean.label, 'Mark clean');
});

test('the section pair is named alike: Previous section / Next section', () => {
  assert.equal(ACTIONS.prev_section.label, 'Previous section');
  assert.equal(ACTIONS.next_section.label, 'Next section');
});

test('Transpose, never Shift, on every label a person reads', () => {
  assert.equal(OVERRIDE_LABELS.shift, 'Transpose');
  assert.match(read('../screens/dashboard.js'), />Transpose<\/div>/);
  assert.match(read('../screens/setlist-share.js'), /field: 'default_shift', label: 'Transpose'/);
  assert.match(read('../screens/song.js'), /<div>Transpose: <span data-shift-source>/);
  for (const f of ['../screens/practice.js', '../screens/dashboard.js', '../screens/song.js', '../screens/setlist-share.js']) {
    assert.ok(!/>Shift</.test(read(f)) && !/label: 'Shift'/.test(read(f)), `${f} still shows "Shift"`);
  }
});

test('Gig ready on the setlist, Up to speed on progress (not Readiness), no "cold", No recording yet', () => {
  const dash = read('../screens/dashboard.js');
  const prog = read('../screens/progress.js');
  assert.match(dash, />Gig ready</);
  assert.match(prog, />Up to speed</);
  assert.ok(!/>Readiness</.test(dash + prog));
  assert.ok(!/LENGTH-WEIGHTED/.test(prog));
  assert.match(dash, />gone quiet</);
  assert.match(prog, /'getting rusty'/);
  assert.match(prog, />Getting rusty</);
  assert.ok(!/>cold<|'going cold'|Going cold|gone cold/.test(dash + prog));
  assert.match(dash, />No recording yet</);
  assert.ok(!/needs audio<|BIND A FILE|bind a song/i.test(dash));
});

test('the song screen says "My settings" and "Reset to band default"', () => {
  const song = read('../screens/song.js');
  assert.match(song, /My settings in \$\{escapeHtml\(payload\.setlist\.name\)\}/);
  assert.match(song, />Reset to band default</);
  assert.ok(!/Mine in |Back to the setlist/.test(song));
});

test('no "rung" on screen: the ladder is described in speeds', () => {
  // Comments, identifiers and data-* hooks may still say rung (data-next-rung is selected on);
  // what a person reads -- the text inside template and string literals -- must not.
  const visible = (src) => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '')
      .replace(/addEventListener\('[\w-]+'/g, ''); // player.js's 'rung' event name is not copy
    const literals = [...code.matchAll(/`[^`]*`|'[^'\n]*'/g)].map((m) => m[0]);
    return literals.join('\n').replace(/data-[\w-]+/g, '').replace(/\$\{[^}]*\}/g, '');
  };
  for (const f of ['../screens/practice.js', '../screens/progress.js']) {
    assert.ok(!/\brungs?\b/i.test(visible(read(f))), `${f} still shows "rung" to a person`);
  }
  const practice = read('../screens/practice.js');
  assert.match(practice, /'Faster now'/);
  assert.ok(!/Ladder advanced/.test(practice));
  // The line moved into nextSpeedHtml (2026-12-22, Auto speed-up); its output is asserted in
  // test_auto_advance.mjs.
  assert.match(practice, /const speed = `<span class="p-accent">\$\{next\}%<\/span>`;/);
  assert.match(practice, /`Next speed \$\{speed\} after \$\{reps\}`/);
  assert.match(practice, /'count starts again at the new speed'/);
  assert.match(read('../screens/progress.js'), /'SPEED-UPS'/);
});

test('one name per destination: "Practice history" and "library"', () => {
  assert.match(read('../screens/song-mobile.js'), /data-history>Practice history</);
  assert.match(read('../screens/progress.js'), /title: 'Practice history'/);
  assert.ok(!/title: 'Progress'/.test(read('../screens/progress.js')));
  assert.match(read('../screens/song-mobile.js'), /[Rr]emoves the song from your library/);
  assert.match(read('../song-delete.js'), /It leaves your library and every setlist you own/);
  assert.ok(!/song list and every setlist/.test(read('../song-delete.js')));
});

test('practice.js labels carry classes, not inline font sizes (docs/11 B)', () => {
  const src = read('../screens/practice.js');
  assert.ok(!/style="font-size:/.test(src));
  assert.ok(!/style="display:flex;justify-content:space-between/.test(src), 'the help rows are classed');
  const css = read('../css/practice.css');
  for (const cls of ['p-ctl-lbl', 'p-help-close', 'p-help-row', 'p-help-name', 'p-help-keys']) {
    assert.ok(css.includes(`.${cls}`), `.${cls} in css/practice.css`);
  }
});

test('the practice ring says LOOP', () => {
  assert.match(read('../screens/practice.js'), /letter-spacing="3\.5">LOOP<\/text>/);
});

test('one app name on screen: Practice', () => {
  assert.match(read('../index.html'), /<title>Practice<\/title>/);
  assert.match(read('../signin.html'), /<h1>Practice<\/h1>/);
  assert.match(read('../join.html'), /Practice<\/title>/);
  const dash = read('../screens/dashboard.js');
  assert.equal((dash.match(/>PRACTICE<\/div>/g) || []).length, 1, 'one shared top bar');
  assert.equal((dash.match(/dashBarHtml\(/g) || []).length, 3, 'defined once, used by both dashboard render paths');
  assert.ok(!/WOODSHED/.test(dash));
  assert.equal(JSON.parse(read('../manifest.json')).name, 'Practice');
});

test('the practice screen has a visible "? Shortcuts" button, wired to the help action, hidden on a phone', () => {
  const src = read('../screens/practice.js');
  assert.match(src, /data-help-btn[\s\S]{0,400}>\? Shortcuts<\/button>/);
  assert.ok(src.includes("root.querySelector('[data-help-btn]').addEventListener('click', () => dispatch('help', 'ui'));"),
    'through the one action table, not a private toggle');
  // docs/11 D: practice.css is mobile-first -- hidden in the base (phone) rules, shown on a wide screen
  assert.match(read('../css/practice.css'), /\n\.p-help-btn \{ display: none;/);
  assert.match(read('../css/practice.css'), /\.p-help-btn \{ display: inline-flex; \}/);
});

if (failures) process.exitCode = 1;
