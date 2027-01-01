// web/tests/test_dashboard_list.mjs — docs/11 E, "Dashboard as a list": one layout for every
// width, built from the phone dashboard.
//
//  * a top bar with the app name and a ⋯ menu (Share/People, Capture and Devices behind their
//    capability, the signed-in name, Sign out, and Delete this setlist for the owner);
//  * the setlist pills scroll sideways, then "+ New setlist";
//  * Next up is one card with a Practice button;
//  * the songs are rows: number, title + artist, an "up to speed" bar with %, last practised,
//    transpose; a song nobody has practised yet says "Not started" instead of a 0% bar. Wide
//    screens add the Sections and Full song cells, with real classes, never nth-child;
//  * the 9-column fixed grid, the injected <style> and the !important phone overrides are gone;
//  * the API calls and their bodies are exactly the ones the dashboard always made.
//
// mount() needs a DOM; the markup helpers it draws with are run here, the rest is read from source.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  rowView, rowHtml, menuHtml, emptyMenuHtml, nextUpHtml, summaryText,
} from '../screens/dashboard.js';
import { WIDE_QUERY } from '../layout.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
// a Windows checkout has CRLF; the multi-line snippets below are written with LF
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const song = (over = {}) => ({
  slug: 'song-1', entry_id: 'e1', title: 'Snow', artist: 'Band', shift: 0, needs_audio: false,
  progress: 0.42, readiness: 0.6, section_count: 3, sections_under_target: 2,
  last_practised: new Date().toISOString(), runs: 4, last_run: new Date().toISOString(),
  freshness: 'fresh', ...over,
});

// ---- rows ----------------------------------------------------------------------------------
test('a practised song shows its gig-ready bar and percentage', () => {
  const v = rowView(song());
  assert.equal(v.kind, 'progress');
  assert.equal(v.pct, 42);
  const html = rowHtml(song(), 1, false);
  assert.match(html, /class="d-track"/);
  assert.match(html, />42%</);
  assert.ok(!/Not started/.test(html));
});

test('a song with no practice yet says "Not started", not a 0% bar', () => {
  const fresh = song({ progress: 0, last_practised: null, runs: 0, last_run: null, freshness: 'never_played' });
  assert.equal(rowView(fresh).kind, 'not-started');
  const html = rowHtml(fresh, 2, false);
  assert.match(html, />Not started</);
  assert.ok(!/d-track/.test(html), 'no empty bar');
  assert.ok(!/>0%</.test(html));
  assert.match(html, /href="#\/song\/song-1"/, 'still opens the song');
});

test('practised but still at 0% is a real 0%, not "Not started"', () => {
  const tried = song({ progress: 0, freshness: 'never_run', last_run: null });
  assert.equal(rowView(tried).kind, 'progress');
  assert.match(rowHtml(tried, 1, false), />0%</);
});

test('a song with no recording is a plain row with no link and says so', () => {
  const na = song({ needs_audio: true, progress: null, last_practised: null, freshness: null });
  assert.equal(rowView(na).kind, 'no-audio');
  const html = rowHtml(na, 3, true);
  assert.match(html, />No recording yet</);
  assert.ok(!/href=/.test(html), 'nothing to open yet');
  // a member cannot upload: only the owner's row offers it (test_attach_audio.mjs)
  assert.ok(!/[Uu]pload/.test(rowHtml({ ...na, artist: '' }, 3, false)));
  assert.match(html, /data-remove/, 'the owner can still take it out');
  assert.match(html, /data-grip/, 'and move it in the running order');
});

test('every row starts with its number (renumberRows rewrites firstElementChild)', () => {
  for (const r of [song(), song({ needs_audio: true, progress: null }), song({ progress: 0, freshness: 'never_played' })]) {
    for (const canEdit of [true, false]) {
      const html = rowHtml(r, 7, canEdit).trim();
      assert.match(html, /^<(a|div) [^>]*>\s*<span class="d-num[^"]*">7<\/span>/, html.slice(0, 200));
    }
  }
});

test('rows keep data-song / data-entry and the .row class the live hold and drag code select on', () => {
  const html = rowHtml(song(), 1, true);
  assert.match(html, /class="row d-row"/);
  assert.match(html, /data-song="song-1"/);
  assert.match(html, /data-entry="e1"/);
  assert.match(html, /draggable="false"/);
});

test('the owner gets a drag grip and a remove control; a member neither', () => {
  const owner = rowHtml(song(), 1, true);
  assert.match(owner, /data-grip/);
  assert.match(owner, /draggable="true"/);
  assert.match(owner, /data-remove/);
  const member = rowHtml(song(), 1, false);
  assert.ok(!/data-grip|data-remove/.test(member));
});

test('transpose, last run, gone quiet, sections and runs', () => {
  assert.equal(rowView(song({ shift: 2 })).shiftText, '+2');
  assert.equal(rowView(song({ shift: -1 })).shiftText, '-1');
  assert.equal(rowView(song({ shift: 0 })).shiftText, '0');
  const html = rowHtml(song({ shift: 2, freshness: 'quiet', runs: 5 }), 1, false);
  assert.match(html, /class="d-shift[^"]*"[^>]*>\+2</);
  assert.match(html, />gone quiet</);
  assert.match(html, /class="d-sections"/);
  assert.match(html, /class="d-full"[^>]*>5\/20</);
  assert.match(html, /class="d-practised"/);
  assert.match(rowHtml(song(), 1, false), /<\/span>today</);
  assert.match(rowHtml(song({ section_count: 2, sections_under_target: 0 }), 1, false), /all at target/);
});

test('titles are escaped', () => {
  assert.match(rowHtml(song({ title: '<b>x</b>' }), 1, false), /&lt;b&gt;x&lt;\/b&gt;/);
});

// ---- the ⋯ menu ----------------------------------------------------------------------------
const base = { currentSetlist: 'sl1', memberCount: 1, captureEnabled: false, devicesEnabled: false,
  user: { display_name: 'Ana' } };

test('the owner\'s menu: Share, the signed-in name, Sign out, Delete this setlist', () => {
  const html = menuHtml({ ...base, canEdit: true });
  assert.match(html, /href="#\/share\/sl1"[^>]*data-share|data-share[^>]*href="#\/share\/sl1"/);
  assert.match(html, />Share</);
  assert.match(html, /data-user[^>]*>[^<]*Ana/);
  assert.match(html, /data-sign-out/);
  assert.match(html, /data-delete-setlist[^>]*>Delete this setlist</);
});

test('a member sees People with the member count, and no Delete', () => {
  const html = menuHtml({ ...base, canEdit: false, memberCount: 4 });
  assert.match(html, />People &middot; 4</);
  assert.ok(!/data-delete-setlist/.test(html));
});

test('Capture only with its capability; Devices a full entry only with a device', () => {
  assert.ok(!/#\/capture/.test(menuHtml({ ...base, canEdit: true })));
  assert.match(menuHtml({ ...base, canEdit: true, captureEnabled: true }), /href="#\/capture"/);
  const without = menuHtml({ ...base, canEdit: true });
  assert.match(without, /d-devices-small" data-devices-link/, 'the first device still has a way in');
  assert.ok(!/class="pill" data-devices-link/.test(without));
  const withDevice = menuHtml({ ...base, canEdit: true, devicesEnabled: true });
  assert.match(withDevice, /class="pill" data-devices-link/);
  assert.ok(!/d-devices-small/.test(withDevice));
});

test('the empty dashboard menu still reaches Devices and Sign out, with no setlist actions', () => {
  const html = emptyMenuHtml({ captureEnabled: false, devicesEnabled: false, user: { display_name: 'Ana' } });
  assert.match(html, /data-user[^>]*>[^<]*Ana/);
  assert.match(html, /d-devices-small" data-devices-link/, 'pairing the first device starts here');
  assert.match(html, /href="#\/devices"/);
  assert.match(html, /data-sign-out/);
  assert.ok(!/data-share/.test(html), 'nothing to share yet');
  assert.ok(!/data-delete-setlist/.test(html), 'nothing to delete yet');
  const withDevice = emptyMenuHtml({ captureEnabled: true, devicesEnabled: true, user: { display_name: 'Ana' } });
  assert.match(withDevice, /href="#\/capture"/);
  assert.match(withDevice, /class="pill" data-devices-link/);
  assert.ok(!/d-devices-small/.test(withDevice));
});

test('the empty dashboard draws the same top bar and ⋯ menu as a setlist', () => {
  const src = read('../screens/dashboard.js');
  const empty = src.slice(src.indexOf('function renderEmpty'), src.indexOf('async function refresh'));
  assert.match(empty, /dashBarHtml\(/);
  assert.match(empty, /emptyMenuHtml\(/);
  assert.match(empty, /data-sign-out/);
  assert.match(empty, /wireMenu\(el\)/);
  assert.match(src, /function dashBarHtml[\s\S]*class="ui-more" data-menu/);
});

// ---- next up and the summary line ----------------------------------------------------------
test('Next up is one block with a Practice button', () => {
  const html = nextUpHtml({ song_slug: 's', section_id: 'x', song_title: 'Snow', section_name: 'Solo',
    kind: 'learn', target_speed: 100, reached: 0.8 });
  assert.match(html, /class="d-next"/);
  assert.match(html, /href="#\/practice\/s\/x"[^>]*>Practice</);
  assert.match(html, /Snow &mdash; Solo/);
  assert.match(nextUpHtml(null), /Nothing needs you/);
});

test('the summary line says tuning, the song count and songs with no recording', () => {
  assert.equal(summaryText({ tuning: 'Eb standard', song_count: 9, needs_audio_count: 1 }),
    'Eb standard · 9 songs · 1 with no recording yet');
  assert.equal(summaryText({ tuning: null, song_count: 1, needs_audio_count: 0 }), '1 song');
});

// ---- one layout: source and stylesheet -----------------------------------------------------
test('no fixed 9-column grid, no injected <style>, no inline row styles', () => {
  const src = read('../screens/dashboard.js');
  assert.ok(!/grid-template-columns:28px 18px 380px/.test(src), 'the fixed grid is gone');
  assert.ok(!/createElement\('style'\)|ensureStyle/.test(src), 'styles live in css/dashboard.css');
  assert.ok(!/class="row[^"]*"[^>]*style=/.test(src), 'rows carry no inline style');
});

test('css/dashboard.css is mobile-first: no nth-child, no !important, only the wide query', () => {
  const css = strip(read('../css/dashboard.css'));
  assert.ok(!/nth-child/.test(css), 'no position-based selector');
  assert.ok(!/!important/.test(css), 'no overrides');
  for (const m of css.matchAll(/@media\s*([^{]+)\{/g)) {
    const q = m[1].trim();
    assert.ok(q === WIDE_QUERY || q === '(hover: none)' || q === '(hover: hover)', `unexpected query ${q}`);
  }
  assert.match(css, /\.ws-dash \.row/);
  // the wide-only cells are hidden in the base (phone) rules, shown under the wide query
  const wide = css.slice(css.indexOf(`@media ${WIDE_QUERY}`));
  assert.match(css.slice(0, css.indexOf('@media')), /\.d-sections, \.d-full, \.d-grip, \.d-head \{ display: none; \}/);
  assert.match(wide, /grid-template-areas/);
  // add song is folded behind "+ Add song" on every width
  assert.match(css, /\.d-add form \{ display: none; \}/);
  assert.match(css, /\.d-add\.open form \{ display: flex; \}/);
  // the setlist pills scroll sideways
  assert.match(css, /\.d-pills \{[^}]*overflow-x: auto/);
});

test('the page uses the shared ui-* components and an ⋯ menu on every width', () => {
  const src = read('../screens/dashboard.js');
  assert.match(src, /class="ws-dash ui-page"/);
  assert.match(src, /class="ws-dash ui-page d-empty"/);
  assert.match(src, /class="ui-more" data-menu/);
  assert.match(src, /class="ui-menu d-menu" data-menu-list hidden/);
  assert.match(src, /data-add-toggle/);
  assert.match(src, /data-new-setlist-toggle/);
});

test('the API calls and bodies are unchanged', () => {
  const src = read('../screens/dashboard.js');
  for (const call of [
    "put(`/setlists/${encodeURIComponent(currentSetlist)}/order`, {\n      entry_ids: entryIds,\n      expected_version: Number(rowsHost.dataset.version),",
    "post(`/setlists/${encodeURIComponent(payload.currentSetlist)}/seen`, { version })",
    "del(`/setlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`,\n          withAffected({ expected_version: payload.version }, n))",
    "del(`/setlists/${encodeURIComponent(id)}`, withAffected({ expected_version: payload.version }, n))",
    "post('/setlists', setlistCreateBody(name, tuning))",
    "postForm('/songs', formData)",
    "post(`/setlists/${encodeURIComponent(currentSetlist)}/entries`, {\n        song_id: bound.id, expected_version: payload.version,",
    "get(`/setlists/${encodeURIComponent(id)}/dashboard`)",
  ]) assert.ok(src.includes(call), `missing: ${call}`);
});

process.exit(failures === 0 ? 0 : 1);
