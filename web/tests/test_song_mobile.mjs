// web/tests/test_song_mobile.mjs — the ONE song screen (docs/11-ux-review.md, C).
//
// song-mobile.js used to be a second screen that song.js handed a phone over to. It is now the
// module that draws the pieces every width shares (the section list, the edit form, the ⋯ sheet,
// the add-section wizard); song.js has the only mount(). This checks the pure pieces directly
// and, lint-style (there is no DOM here to drive), that the fork is really gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  fmtTime, barBeat, sectionListHtml, editFormHtml, editFieldPatch, songMenuHtml, EMPTY_LIST_HTML,
  orderSections, editChangesPlayback, durationLabel, listTapAction, goBackOptions, goBack,
} from '../screens/song-mobile.js';
import { NO_SELECTION_HTML } from '../screens/song.js';
import { EMPTY_LANES_HINT } from '../sections.js';

let failures = 0;
const pending = [];
function test(name, fn) {
  const fail = (err) => { failures += 1; console.error(`FAIL - ${name}`); console.error(err); };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') pending.push(r.then(() => console.log(`ok - ${name}`), fail));
    else console.log(`ok - ${name}`);
  } catch (err) { fail(err); }
}
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '');
const song = read('../screens/song.js');
const mobile = read('../screens/song-mobile.js');
const css = read('../css/song.css');

const tempo = { bpm: 120, time_signature: '4/4', grid_offset_s: 0 }; // beat 0.5 s, bar 2 s
const practice = { start_speed: 60, ladder_step: 5, reps_to_advance: 3 };
const SECTIONS = orderSections([
  { id: 'whole', name: 'Whole song', start_s: 0, end_s: 200, full_song: true, ancestors: [], target_speed: 100 },
  { id: 'solo', name: 'Solo <fast>', start_s: 60, end_s: 90, ancestors: ['whole'], target_speed: 100, snapped: 'bar' },
  { id: 'lick', name: 'Lick', start_s: 62, end_s: 66, ancestors: ['whole', 'solo'], target_speed: 90 },
]);

test('time and bar labels', () => {
  assert.equal(fmtTime(0), '0:00.0');
  assert.equal(fmtTime(83.44), '1:23.4');
  assert.equal(fmtTime(-3), '0:00.0');
  assert.equal(barBeat(0, tempo), '1.1');
  assert.equal(barBeat(2.5, tempo), '2.2');
  assert.equal(barBeat(5, { ...tempo, bpm: 0 }), '', 'no tempo -> no invented bar numbers');
});

test('one screen: song.js has the only mount() and never hands the screen over by viewport', () => {
  assert.ok(!/mountPhone/.test(song), 'song.js must not import a second screen');
  assert.ok(!/if \(isPhone\(\)\) return/.test(song), 'no early hand-over on a phone');
  assert.ok(!/export function mount\b/.test(mobile), 'song-mobile.js is a parts module, not a screen');
  assert.equal((song.match(/export function mount\(/g) || []).length, 1);
});

test('a tap on the phone wizard never creates anything by itself: song-mobile.js has no create handler', () => {
  assert.ok(!/attachCreateHandler/.test(mobile));
  // the lanes' drag-to-create still exists, in song.js, for wide screens
  assert.ok(/attachCreateHandler\(laneRoot, view\(\)/.test(song));
});

test('section list: a row per section, indented by depth, a play button, selection marked', () => {
  const html = sectionListHtml(SECTIONS, tempo, 'solo');
  assert.equal((html.match(/data-row=/g) || []).length, 3);
  assert.match(html, /data-row="solo" aria-current="true" style="padding-left:14px"/);
  assert.match(html, /data-row="lick" aria-current="false" style="padding-left:28px"/);
  assert.match(html, /data-row="whole" aria-current="false">/);
  assert.match(html, /data-select="solo"/);
  assert.ok(!/data-edit/.test(html), 'no Edit button: a section is edited from the practice screen\'s gear (2026-12-22)');
  assert.match(html, /Solo &lt;fast&gt;/, 'names are escaped');
  assert.equal(sectionListHtml([], tempo), EMPTY_LIST_HTML);
  assert.match(EMPTY_LIST_HTML, /\+ Add section/);
  assert.ok(!/\bTap\b/.test(EMPTY_LIST_HTML), 'the empty text works on every width');
});

test('the Practice button is a rounded square with a play triangle and no word (2026-12-22)', () => {
  const html = sectionListHtml(SECTIONS, tempo, null);
  const btn = html.match(/<button[^>]*data-practice="solo"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(btn, 'a practice button per row');
  assert.match(btn[0], /class="ui-btn ui-btn--primary s-play"/);
  assert.match(btn[0], /aria-label="Practice Solo &lt;fast&gt;"/, 'still named for a screen reader');
  assert.match(btn[1], /<svg[^>]*aria-hidden="true"/);
  assert.ok(!/Practice/.test(btn[1]), 'no visible word');
});

test('on a phone the whole row opens practice; on a wide screen it selects (2026-12-22)', () => {
  assert.deepEqual(listTapAction({ practiceId: 'solo' }, true), { practice: 'solo' });
  assert.deepEqual(listTapAction({ practiceId: 'solo' }, false), { practice: 'solo' }, 'the play button practises everywhere');
  assert.deepEqual(listTapAction({ rowId: 'solo' }, true), { practice: 'solo' }, 'a phone has no inspector to select into');
  assert.deepEqual(listTapAction({ rowId: 'solo' }, false), { select: 'solo' }, 'a wide screen keeps the lane/inspector selection');
  assert.equal(listTapAction({}, true), null, 'a tap between rows does nothing');
  // song.js routes the list's clicks through it, asking the breakpoint at tap time (a rotated phone).
  assert.match(strip(song), /listTapAction\(\{[^}]*\}, isPhone\(\)\)/);
  // The row, not just the name, is the target: its padding is part of the tap.
  assert.match(strip(css), /\.s-row \{[^}]*cursor: pointer/);
});

test('under the name: how long the section is, not its bars (2026-12-22)', () => {
  assert.equal(durationLabel(45), '45 s');
  assert.equal(durationLabel(4.4), '4 s');
  assert.equal(durationLabel(202), '3 min 22 s');
  assert.equal(durationLabel(180), '3 min');
  assert.equal(durationLabel(59.6), '1 min', 'rounds before splitting, never "60 s"');
  const html = sectionListHtml(SECTIONS, tempo, null);
  assert.match(html, /<span class="ui-row-sub s-dur">30 s<\/span>/, 'solo is 60-90 s');
  assert.match(html, /<span class="ui-row-sub s-dur">3 min 20 s<\/span>/, 'the whole song');
  assert.ok(!/bars \d/.test(html), 'no bar numbers');
});

test('each section shows its progress the way the song list does', () => {
  // The same measure as the song list's bar: best sustained speed over target (practice.reached),
  // from the server; "Not started" when the ledger has no rep of it, never an empty 0% bar.
  const now = Date.now();
  const days = (n) => new Date(now - n * 86400000).toISOString();
  const list = orderSections([
    { id: 'a', name: 'A', start_s: 0, end_s: 10, ancestors: [], target_speed: 100, reached: null, last_practised: null },
    { id: 'b', name: 'B', start_s: 10, end_s: 20, ancestors: [], target_speed: 100, reached: 0.65, last_practised: days(1) },
    { id: 'c', name: 'C', start_s: 20, end_s: 30, ancestors: [], target_speed: 100, reached: 1, last_practised: days(20), is_cold: true },
    { id: 'd', name: 'D', start_s: 30, end_s: 40, ancestors: [], target_speed: 100, reached: 0, last_practised: days(0) },
  ]);
  const row = (id) => sectionListHtml(list, tempo, null).match(new RegExp(`<div class="ui-row s-row" data-row="${id}"[\\s\\S]*?data-practice`))[0];
  assert.match(row('a'), /<span class="s-prog s-prog--none">Not started<\/span>/);
  assert.ok(!/s-track/.test(row('a')), 'not an empty 0% bar');
  assert.match(row('b'), /<span class="s-fill" style="width:65%"><\/span>/);
  assert.match(row('b'), /<span class="s-pct">65%<\/span>/);
  assert.match(row('b'), /yesterday/);
  assert.match(row('c'), /s-fill s-fill--done/, 'at target');
  assert.match(row('c'), /getting rusty/);
  assert.match(row('d'), /<span class="s-pct">0%<\/span>/, 'practised and still at 0% keeps its bar');
  assert.match(row('d'), /today/);
});

test('edit form: name, start/end, the practice ladder as four explained rows, then Delete; no Advanced', () => {
  // Paolo, 2026-12-22: "start, target, step and reps are all in a single line ... I want them in
  // 4 different rows with label and drop down on the right, a bit bigger, and explaining"; exact
  // seconds and snap belong to Change start / end; "remove the advanced subsection ... and just
  // have the big delete section in red at the end".
  const sec = SECTIONS.find((s) => s.id === 'solo');
  const html = editFormHtml(sec, { sections: SECTIONS, practice, tempo, mode: 'sheet' });
  assert.ok(!/data-advanced|<details|Advanced/.test(html), 'no Advanced fold');
  const order = ['data-f="name"', 'data-range>Change start / end', 'data-go>', 'data-f="start_speed"',
    'data-f="target_speed"', 'data-f="ladder_step"', 'data-f="reps_to_advance"', 'data-delete'].map((h) => html.indexOf(h));
  assert.ok(order.every((i) => i > 0), 'every piece is there');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in that order, Delete last');
  const rows = [...html.matchAll(/<label class="s-lrow">([\s\S]*?)<\/label>/g)].map((m) => m[1]);
  assert.equal(rows.length, 4, 'four ladder rows');
  for (const [i, [title, hint]] of [['Start speed', /where practice begins/i], ['Target speed', /stops/i],
    ['Step', /added .*move up|each step/i], ['Reps', /clean.*before the speed goes up/i]].entries()) {
    assert.match(rows[i], new RegExp(`<b>${title}</b>`), `row ${i + 1} is ${title}`);
    assert.match(rows[i], hint, `${title} explains itself`);
    assert.ok(rows[i].indexOf('<select') > rows[i].indexOf('</b>'), `${title}: the dropdown on the right`);
  }
  assert.match(html, /class="ui-btn ui-btn--danger s-big" data-delete>Delete section&hellip;</, 'Delete, red, big');
  for (const gone of ['data-f="start_s"', 'data-f="end_s"', 'data-snap=', 'data-f="notes"', 'Notes']) {
    assert.ok(!html.includes(gone), `${gone} is not in the form`);
  }
  assert.match(html, /Inside &ldquo;Whole song&rdquo;/);
  assert.match(html, /<option value="60" selected>60%<\/option>/, 'start speed falls back to the song practice default');
  // The server's default for an unset Start outranks the song-level number (2026-12-22).
  assert.match(editFormHtml({ ...sec, default_start_speed: 85 }, { sections: SECTIONS, practice, tempo }),
    /<option value="85" selected>85%<\/option>/);
  assert.match(editFormHtml({ ...sec, start_speed: 45, default_start_speed: 85 }, { sections: SECTIONS, practice, tempo }),
    /<option value="45" selected>45%<\/option>/, 'a Start someone set wins');
  assert.match(html, /data-close>Done</, 'a sheet ends with Done');
});

test('edit form inline (wide screen): no Done; the whole song cannot be deleted', () => {
  const whole = SECTIONS.find((s) => s.id === 'whole');
  const html = editFormHtml(whole, { sections: SECTIONS, practice, tempo, mode: 'inline' });
  assert.ok(!/data-close/.test(html));
  assert.ok(!/data-delete/.test(html));
  assert.match(html, /can&rsquo;t be deleted/);
});

test('edit form in the practice gear: no "Practice this" (you are already there)', () => {
  const sec = SECTIONS.find((s) => s.id === 'solo');
  const html = editFormHtml(sec, { sections: SECTIONS, practice, tempo, mode: 'inline', practiceButton: false });
  assert.ok(!/data-go/.test(html), 'no Practice this button');
  assert.equal((html.match(/data-f="start_speed"/g) || []).length, 1, 'the ladder, drawn once');
  assert.match(editFormHtml(sec, { sections: SECTIONS, practice, tempo }), /data-go>/, 'Practice this still there by default');
});

test('Change start / end owns the exact seconds and the snap now', () => {
  // The wizard's last step shows the span as two editable second fields; snap chips were already
  // its own. Pure parsing is editFieldPatch's (tested below), so the wizard cannot disagree.
  assert.match(mobile, /data-exact-start/);
  assert.match(mobile, /data-exact-end/);
  assert.match(mobile, /editFieldPatch\('start_s', /);
  assert.match(mobile, /editFieldPatch\('end_s', /);
  assert.match(mobile, /data-snap="\$\{m\}"/, 'snap chips in the wizard');
});

test('which edits change how the practice screen plays (and so need a fresh payload)', () => {
  // 2026-12-22, Paolo: a section that started at 50% was too slow; raising its ladder Start from
  // the practice screen must take effect there, which means re-reading the resume speed the
  // server derives from the ledger -- the browser does not recompute it.
  for (const p of [{ start_speed: 75 }, { target_speed: 90 }, { ladder_step: 2.5 }, { reps_to_advance: 4 },
    { start_s: 61 }, { end_s: 80 }, { snapped: 'bar' }, { name: 'x', start_s: 1, end_s: 2 }]) {
    assert.equal(editChangesPlayback(p), true, JSON.stringify(p));
  }
  for (const p of [{ name: 'Riff' }, { notes: 'palm mute' }, {}]) {
    assert.equal(editChangesPlayback(p), false, JSON.stringify(p));
  }
});

test('edit field rules: empty names and unparseable numbers send nothing', () => {
  assert.deepEqual(editFieldPatch('name', '  Bridge '), { name: 'Bridge' });
  assert.equal(editFieldPatch('name', '   '), null);
  assert.deepEqual(editFieldPatch('start_s', '61.250 s'), { start_s: 61.25 });
  assert.equal(editFieldPatch('end_s', 'abc'), null);
  assert.deepEqual(editFieldPatch('reps_to_advance', '4'), { reps_to_advance: 4 });
  assert.deepEqual(editFieldPatch('ladder_step', '2.5'), { ladder_step: 2.5 });
  assert.deepEqual(editFieldPatch('notes', ''), { notes: '' });
  assert.equal(editFieldPatch('lane', '3'), null, 'derived fields are never written');
});

test('song settings: practice history for all; the owner also gets the tuning and, last, a red Delete (2026-12-22)', () => {
  const owner = songMenuHtml({ owned: true, tuning: 'D standard' });
  assert.ok(!/Advanced|<details/.test(owner), 'no Advanced fold');
  assert.match(owner, /data-history>Practice history</);
  // The tuning the record was made in, correctable by its owner: a dropdown of the known names
  // plus "Not set", the current one selected. Called "tuning", never a key: D standard is how
  // the instrument is tuned, not what key the song is in.
  assert.match(owner, /<b>Tuning of the recording<\/b>/);
  assert.match(owner, /<select class="ui-field[^"]*" data-song-tuning>/);
  assert.match(owner, /<option value="">Not set<\/option>/);
  assert.match(owner, /<option value="D standard" selected>D standard<\/option>/);
  assert.match(owner, /<option value="Drop D">Drop D<\/option>/);
  assert.match(owner, /<option value="Eb standard">E♭ standard<\/option>/);
  assert.match(songMenuHtml({ owned: true, tuning: null }), /<option value="" selected>Not set<\/option>/);
  // Delete is the last thing in the sheet, red, and still opens the confirm dialog (song.js).
  assert.match(owner, /class="ui-btn ui-btn--danger s-big" data-del-song>Delete song&hellip;<\/button>\s*$/);
  assert.ok(owner.indexOf('data-close') < owner.indexOf('data-del-song'));
  const member = songMenuHtml({ owned: false, tuning: 'D standard' });
  assert.ok(!/data-del-song|data-song-tuning|Advanced/.test(member), 'only the owner changes the song');
  assert.match(member, /Practice history/);
  assert.match(member, /data-close>Close</);
});

test('song.js saves the tuning as the song\'s own (owner PATCH) and re-reads the page', () => {
  assert.match(song, /songMenuHtml\(\{ owned: payload\.owned, tuning: knownRecordingTuning\(payload\.recording\), needsAudio: payload\.needs_audio \}\)/);
  assert.match(song, /patch\(`\/songs\/\$\{encodeURIComponent\(slug\)\}`, \{ recording_tuning: [^}]*\|\| null \}\)/);
});

test('song.js: one ⋯ sheet, one wizard for every width, the edit form only inline beside the lanes on a wide screen', () => {
  assert.match(song, /barHtml\(\{ back: '#\/', backLabel: 'Back to setlists', title: payload\.title, sub, more: 'data-more'/);
  assert.match(song, /overlays\.openSheet\('Song settings', songMenuHtml\(\{ owned: payload\.owned, tuning: /);
  assert.match(song, /root\.querySelector\('\[data-add\]'\)\.addEventListener\('click', openAddWizard\)/);
  assert.ok(!/isPhone\(\)[^\n]*openWizard|openWizard[^\n]*isPhone\(\)/.test(song), 'the wizard is not gated by width');
  assert.ok(!/openSheet\('Edit section'/.test(song), 'no phone edit sheet: the practice screen\'s gear edits a section');
  assert.ok(!/data-edit/.test(song), 'the list has no Edit button to listen for');
  assert.match(song, /mode: 'inline'/);
  assert.ok(!/advancedOpen/.test(song), 'no Advanced state left to remember');
  assert.match(NO_SELECTION_HTML, /drag across the lanes, or use <b>\+ Add section<\/b>/);
});

test('My settings (tempo, volume, reset) is on every width, folded on a phone', () => {
  assert.match(song, /<details class="s-ov" data-overrides\$\{phoneAtMount \? '' : ' open'\}>/);
  assert.match(song, /data-ov-field="tempo_pct"/);
  assert.match(song, /data-ov-field="gain_db"/);
  assert.match(song, /overrideBody\(input\.dataset\.ovField, input\.value\)/, 'validated by web/overrides.js');
});

test('selection is one piece of state: the list selects the lanes and the lanes select the list', () => {
  assert.match(song, /function selectSection\(id\) \{\s*selectedId = id;\s*renderLanes\(\);/);
  assert.match(song, /onSelect: \(id\) => \{ selectedId = id;[^\n]*renderList\(\); \}/);
  assert.match(song, /else if \(act\?\.select\) selectSection\(act\.select\)/);
});

test('section writes are unchanged: one PUT body, one DELETE, keys from ids.js', () => {
  assert.equal((song.match(/put\(`\/songs\/\$\{encodeURIComponent\(slug\)\}\/sections\//g) || []).length, 2,
    'patchSection (a full replace) and createSection');
  assert.equal((song.match(/del\(`\/songs\/\$\{encodeURIComponent\(slug\)\}\/sections\//g) || []).length, 1);
  assert.ok(!/put\(|del\(/.test(strip(mobile)), 'song-mobile.js writes nothing itself');
  assert.match(song, /save: \(partial\) => patchSection\(sec\.id, partial\)/);
});

test('the empty lanes say the gesture out loud', () => {
  assert.equal(EMPTY_LANES_HINT, 'Drag across the lanes, or use + Add section');
  assert.match(read('../sections.js'), /if \(!sectionsData\.length\) \{[\s\S]*?hint\.textContent = EMPTY_LANES_HINT;[\s\S]*?pointer-events:none/);
});

test('css/song.css is mobile-first: the editor and inline form are added on wide screens only', () => {
  assert.match(css, /\.s-editor, \.s-inspector \{ display: none; \}/);
  const wide = css.slice(css.indexOf('@media (min-width: 761px) and (min-height: 501px)'));
  assert.ok(wide.length > 100, 'one wide-screen block');
  assert.match(wide, /\.s-editor \{ display: flex;/);
  assert.match(wide, /\.s-inspector \{ display: block;/);
  assert.ok(!/!important|nth-child/.test(css));
  assert.ok(!/max-width: 760px/.test(css), 'no phone override block: phone is the base');
  assert.ok(!/createElement\('style'\)|ensureStyle/.test(song + mobile), 'styles live in css/song.css');
});


test('go back to: the section\'s own speeds, Start to Target, in its own row (2026-12-22)', () => {
  const sec = { id: 'solo', name: 'Solo', start_s: 60, end_s: 90, ancestors: [], target_speed: 100,
    start_speed: 50, ladder_step: 10, starting_speed_pct: 100 };
  assert.deepEqual(goBackOptions(sec, practice), [50, 60, 70, 80, 90, 100]);
  assert.deepEqual(goBackOptions({ ...sec, start_speed: null, default_start_speed: 60, ladder_step: null }, practice),
    [60, 65, 70, 75, 80, 85, 90, 95, 100], 'unset Start and Step: the defaults the ladder uses');
  const html = editFormHtml(sec, { sections: SECTIONS, practice, tempo });
  const row = html.match(/<div class="s-goback">[\s\S]*?<\/div>\s*<\/div>/);
  assert.ok(row, 'a Go back row');
  assert.match(row[0], /<select[^>]*data-rewind-speed/);
  assert.ok(!/<select[^>]*data-f=/.test(row[0]), 'choosing a speed saves nothing by itself');
  assert.match(row[0], /<option value="70">70%<\/option>/);
  assert.match(row[0], /data-rewind>Go back&hellip;<\/button>/);
  assert.ok(!/s-goback/.test(editFormHtml({ ...sec, full_song: true }, { sections: SECTIONS, practice, tempo })),
    'the whole song has no ladder to go back on');
});

test('go back to: asks first, then appends one mark (not a rep) with the speed', async () => {
  const posted = [];
  let asked = null;
  const deps = {
    ask: async (o) => { asked = o; return true; },
    post: async (path, body) => { posted.push([path, body]); },
    newId: () => 'id1',
  };
  assert.equal(await goBack({ speed: 70, song: 's1', section: 'solo', setlist: 'set1' }, deps), true);
  assert.match(asked.title, /Go back to 70%/);
  assert.match(asked.body, /70% and above/);
  assert.match(asked.body, /history/);
  assert.deepEqual(posted, [['/reps', {
    id: 'id1', song: 's1', section: 'solo', speed: 70, rewind_to: 70, semitones: 0,
    pass: false, clean: false, loop_s: 0, source: 'ui', setlist: 'set1',
  }]]);
  posted.length = 0;
  assert.equal(await goBack({ speed: 70, song: 's1', section: 'solo' }, { ...deps, ask: async () => false }), false);
  assert.deepEqual(posted, [], 'cancelled: nothing written');
});

test('go back to: both places that draw the form wire it, and the practice screen re-reads after', () => {
  assert.match(strip(mobile), /querySelector\('\[data-rewind\]'\)/);
  assert.match(strip(song), /goBack: \(speed\) => goBack\(/);
  const practiceSrc = strip(read('../screens/practice.js'));
  assert.match(practiceSrc, /goBack: async \(speed\) => \{/);
  assert.match(practiceSrc, /if \(await goBack\([^)]*\)[^)]*\) \{\s*playbackEdited = true;\s*closeSheet\(\);/);
});

await Promise.all(pending);
process.exitCode = failures ? 1 : 0;
