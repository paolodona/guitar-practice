// web/tests/test_practice_edit.mjs — the practice screen's gear: ONE sheet for everything about
// the section being practised.
//
// 2026-12-22, Paolo, practising a riff that started at 50%: "that's way too low for me ... when I
// reloaded the page it went back to 50%". The resume speed is the server's (the ladder's Start,
// or the rung earned above it from the ledger), so the section's own ladder has to be editable
// from where the practising happens. Then, the same day: "it's a bit jarring that certain things
// I do from the menu, some other things I need to go back to the list and click edit" -- so the
// playback settings and the section's settings are one sheet behind one gear, and the song
// page's list keeps only Practice.
//
// The wiring lives inside mount()'s closures, where there is no DOM to drive it, so -- the same
// narrow trade test_practice_speed.mjs makes -- it is checked against the source. The form itself
// is song-mobile.js's, tested in test_song_mobile.mjs: ONE edit form, never a second copy.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// a Windows checkout may have CRLF; the patterns below are written with bare newlines
const src = readFileSync(fileURLToPath(new URL('../screens/practice.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

/** The body of `function openSettings() { ... }`, brace-matched. */
function openSettingsBody() {
  const start = src.indexOf('function openSettings() {');
  assert.ok(start !== -1, 'no openSettings() in practice.js');
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j);
  }
  throw new Error('unbalanced braces in openSettings()');
}

test('the bar has a gear, not a ⋯, and it opens the one settings sheet', () => {
  const bar = src.slice(src.indexOf('<div class="p-bar">'), src.indexOf('<div class="p-meta">'));
  assert.match(bar, /data-settings aria-label="Section settings"[^>]*>\$\{GEAR_ICON\}<\/button>/);
  assert.ok(!/&#8943;/.test(bar), 'no ⋯ left on the bar');
  assert.match(src, /querySelector\('\[data-settings\]'\)\.addEventListener\('click', openSettings\)/);
});

test('one sheet: playback controls, then the section form, then the shortcuts', () => {
  const body = openSettingsBody();
  const order = ['data-ctl-slot', 'data-section-form', 'data-sheet-help'].map((h) => body.indexOf(h));
  assert.ok(order.every((i) => i > 0), 'all three are in the sheet');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in that order');
  assert.match(body, /querySelector\('\[data-ctl-slot\]'\)\.appendChild\(ctlCol\)/, 'the header\'s own controls, moved, not copied');
  assert.match(body, /onClose: \(\) => \{ ctlHome\.appendChild\(ctlCol\);/, 'and moved back on close');
  assert.ok(!/data-sheet-edit|Edit this section/.test(src), 'no second step into a separate edit sheet');
});

test('it reuses the song page\'s edit form and wizard, with the ladder out of Advanced', () => {
  assert.match(src, /import \{[^}]*editFormHtml[^}]*\} from '\.\/song-mobile\.js'/);
  assert.match(src, /import \{[^}]*wireEditForm[^}]*\} from '\.\/song-mobile\.js'/);
  assert.match(src, /import \{[^}]*openWizard[^}]*\} from '\.\/song-mobile\.js'/);
  assert.match(openSettingsBody(), /editFormHtml\(editing, \{[^}]*practiceButton: false/);
  assert.ok(!/advancedOpen|ladderUp/.test(openSettingsBody()), 'no Advanced fold to configure');
  assert.ok(!/data-f="start_speed"/.test(src), 'no second ladder form in practice.js');
});

test('one write path: the same full-replace PUT the song page sends, echoing every field', () => {
  assert.match(src, /put\(`\/songs\/\$\{encodeURIComponent\(payload\.slug\)\}\/sections\/\$\{encodeURIComponent\(section\.id\)\}`/);
  // full_song must be echoed back or the first edit strips it (song.js's patchSection, found live
  // 2026-09-21); notes too, now that the form no longer shows them, or a save would erase one.
  for (const f of ['start_speed', 'target_speed', 'ladder_step', 'reps_to_advance', 'full_song', 'lead_in_beats', 'counts_toward_readiness', 'snapped', 'notes']) {
    assert.match(src, new RegExp(`${f}: current\\.${f}`), `${f} is echoed`);
  }
});

test('a change that alters playback re-reads the screen when the sheet closes; a rename does not', () => {
  assert.match(src, /if \(editChangesPlayback\(partial\)\) playbackEdited = true;/);
  assert.match(src, /if \(playbackEdited\) route\(\);/);
  assert.match(src, /import \{[^}]*\broute\b[^}]*\} from '\.\.\/app\.js'/);
});

test('deleting the section leaves for the song page; the wizard\'s overlay closes on unmount', () => {
  assert.match(src, /go\(`#\/song\/\$\{encodeURIComponent\(payload\.slug\)\}`\)/);
  assert.match(src, /overlays\.closeAny\(\);\n\s*document\.removeEventListener\('visibilitychange', holdScreen\)/);
});

process.exitCode = failures ? 1 : 0;
