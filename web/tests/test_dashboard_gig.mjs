// web/tests/test_dashboard_gig.mjs — gig readiness on the dashboard (Paolo, 2026-12-23): the
// card (progress, verdict, freshness filters, next up, the owner's gig settings) and what a
// song row says about runs. The DOM wiring is read from source; the markup helpers run.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  hoursLabel, dateLabel, verdictText, gigCardHtml, runsCostText, rowView, rowHtml,
} from '../screens/dashboard.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const now = new Date('2026-12-23T12:00:00Z');
const forecast = (over = {}) => ({
  remaining_minutes: 1800, pace_minutes_per_week: 150, needed_minutes_per_week: 255,
  ready_on: '2027-03-31', verdict: 'behind', ...over,
});
const board = (over = {}) => ({
  progress: 0.33, parts: 0.4, runs_done: 140, runs_total: 560, runs_target: 20,
  weeks_to_gig: 8, date: '2027-02-17', total_duration_s: 7200,
  freshness: { never_played: 6, never_run: 3, quiet: 4 }, forecast: forecast(),
  next_up: { song_slug: 's1', song_title: 'Snow', kind: 'run', section_id: 'whole-song',
    section_name: 'Whole song', target_speed: 100, reached: 0.1, freshness: 'quiet',
    last_run: new Date(Date.now() - 36 * 86400000).toISOString() },
  ...over,
});

test('minutes read as hours', () => {
  assert.equal(hoursLabel(45), '45m');
  assert.equal(hoursLabel(120), '2h');
  assert.equal(hoursLabel(255), '4h15');
  assert.equal(hoursLabel(65), '1h05');
  assert.equal(hoursLabel(0.2), '1m', 'a little is not nothing');
  assert.equal(hoursLabel(0), '0m');
});

test('a date says the year only when it is not this one', () => {
  assert.equal(dateLabel('2026-12-30', now), '30 Dec');
  assert.equal(dateLabel('2027-03-31', now), '31 Mar 2027');
});

test('the verdict says what to do', () => {
  assert.match(verdictText(forecast(), now), /2h30 a week; you need 4h15.*31 Mar 2027/);
  assert.match(verdictText(forecast({ pace_minutes_per_week: 0, ready_on: null }), now),
    /Nothing in the last 4 weeks.*4h15 a week/);
  assert.match(verdictText(forecast({ verdict: 'on_track' }), now), /On track/);
  assert.match(verdictText(forecast({ verdict: 'ahead' }), now), /Ahead/);
  assert.match(verdictText(forecast({ verdict: 'no_pace' }), now), /need 4h15 a week/);
  assert.match(verdictText(forecast({ verdict: 'no_pace', needed_minutes_per_week: null }), now),
    /30h of practice to go/);
  assert.match(verdictText(forecast({ verdict: 'no_gig', needed_minutes_per_week: null }), now),
    /2h30 a week.*31 Mar 2027/);
  assert.match(verdictText(forecast({ verdict: 'ready' }), now), /Gig ready/);
  assert.match(verdictText(forecast({ verdict: 'past' }), now), /date has passed/);
});

test('the card: progress, weeks, parts, runs and the verdict', () => {
  const html = gigCardHtml(board(), { canEdit: false, now });
  assert.match(html, />33%</);
  assert.match(html, /width:33%/);
  assert.match(html, /8 weeks to the gig/);
  assert.match(html, /Parts 40% &middot; Runs 140\/560/);
  assert.match(html, /you need 4h15/);
  assert.ok(!/data-gig-edit/.test(html), 'a member cannot set the gig');
});

test('parts are left out when no song has sections; no date is said', () => {
  const html = gigCardHtml(board({ parts: null, weeks_to_gig: null }), { canEdit: false, now });
  assert.ok(!/Parts/.test(html));
  assert.match(html, /No gig date/);
});

test('freshness counts are filter buttons; a count of none is left out', () => {
  const html = gigCardHtml(board(), { canEdit: false, now, filter: 'quiet' });
  assert.match(html, /data-filter="never_played" aria-pressed="false">6 never played</);
  assert.match(html, /data-filter="never_run" aria-pressed="false">3 never run through</);
  assert.match(html, /data-filter="quiet" aria-pressed="true">4 gone quiet</);
  const clean = gigCardHtml(board({ freshness: { never_played: 0, never_run: 0, quiet: 0 } }),
    { canEdit: false, now });
  assert.ok(!/data-filter/.test(clean));
});

test('next up: a full run says when the last one was, a section says how far it is', () => {
  const run = gigCardHtml(board(), { canEdit: false, now });
  assert.match(run, /Snow &mdash; full run/);
  assert.match(run, /last one 5 weeks ago/);
  assert.match(run, /href="#\/practice\/s1\/whole-song"[^>]*>Practice</);
  const never = gigCardHtml(board({ next_up: { ...board().next_up, last_run: null } }), { canEdit: false, now });
  assert.match(never, /never run through/);
  const learn = gigCardHtml(board({ next_up: { ...board().next_up, kind: 'learn', section_id: 'x',
    section_name: 'Solo', reached: 0.6 } }), { canEdit: false, now });
  assert.match(learn, /Snow &mdash; Solo/);
  assert.match(learn, /at 60% &middot; 40% below target/);
});

test('the owner sets the gig date and the run target, and sees what it costs', () => {
  const html = gigCardHtml(board(), { canEdit: true, now });
  assert.match(html, /data-gig-edit/);
  assert.match(html, /<form[^>]*data-gig-form[^>]*hidden/);
  assert.match(html, /type="date"[^>]*value="2027-02-17"/);
  assert.match(html, /type="number"[^>]*min="1"[^>]*max="200"[^>]*value="20"/);
  assert.equal(runsCostText(20, 7200), '20 full runs of every song is about 40h of playing.');
  assert.match(gigCardHtml(board({ date: null }), { canEdit: true, now }), />Set gig date</);
});

const row = (over = {}) => ({
  slug: 's1', entry_id: 'e1', title: 'Snow', artist: '', shift: 0, needs_audio: false,
  progress: 0.35, readiness: 0.5, section_count: 1, sections_under_target: 1,
  last_practised: now.toISOString(), runs: 7, last_run: new Date().toISOString(),
  freshness: 'fresh', ...over,
});

test('a row shows overall progress, runs out of the target and the last run', () => {
  const v = rowView(row(), 20);
  assert.equal(v.pct, 35);
  assert.equal(v.runsText, '7/20');
  assert.equal(v.lastRun, 'today');
  const html = rowHtml(row(), 1, false, 20);
  assert.match(html, /data-fresh="fresh"/);
  assert.match(html, /class="d-full"[^>]*>7\/20</);
});

test('never played, never run and gone quiet are said on the row', () => {
  const fresh = row({ progress: 0, runs: 0, last_run: null, last_practised: null, freshness: 'never_played' });
  assert.equal(rowView(fresh, 20).kind, 'not-started');
  assert.equal(rowView(fresh, 20).lastRun, 'never');
  assert.equal(rowView(row({ last_run: null, freshness: 'never_run' }), 20).lastRun, 'never run');
  assert.match(rowHtml(row({ freshness: 'quiet' }), 1, false, 20), />gone quiet</);
});

test('the screen saves the gig with the version it saw, and filters without losing rows', () => {
  const src = readFileSync(fileURLToPath(new URL('../screens/dashboard.js', import.meta.url)), 'utf8');
  assert.ok(src.includes('patch(`/setlists/${encodeURIComponent(id)}`'));
  assert.ok(src.includes('expected_version: payload.version'));
  const css = readFileSync(fileURLToPath(new URL('../css/dashboard.css', import.meta.url)), 'utf8');
  assert.match(css, /\.ws-dash \.row\[hidden\] \{ display: none; \}/);
});

process.exit(failures === 0 ? 0 : 1);
