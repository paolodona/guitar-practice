// web/tests/test_dashboard_data.mjs — docs/09 task 2.9: dashboard-data.js composes the
// dashboard payload from the hosted endpoints (the hosted GET /setlists/{id} has entries
// only). Fixtures use the REAL hosted shapes (routers/setlists.py, songs.py, reps.py).

import assert from 'node:assert/strict';
import {
  composeDashboard, composeRow, pickNextUp, weeksToGig, buildDashboardPayload,
} from '../dashboard-data.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try { await fn(); console.log(`ok - ${name}`); } catch (err) {
      console.error(`FAIL - ${name}`); console.error(err); process.exitCode = 1;
    }
  });
}

const NOW = new Date('2026-12-21T12:00:00Z');

const setlist = {
  id: 'sl1', name: 'Gig', tuning: 'Eb standard', date: '2027-01-18', venue: null, notes: null,
  version: 4, role: 'owner', owner: { id: 'u1', display_name: 'P' }, member_count: 1,
  entries: [
    { id: 'e1', song_id: 'sA', title: 'Alpha', artist: 'A', position: 0, shift: { value: -1, source: 'derived' } },
    { id: 'e2', song_id: 'sB', title: 'Beta', artist: null, position: 1, shift: { value: 0, source: 'entry' } },
    { id: 'e3', song_id: 'sC', title: 'Gamma', artist: null, position: 2, shift: { value: 2, source: 'override' } },
  ],
};
const songList = { songs: [
  { id: 'sA', title: 'Alpha', artist: 'A', needs_audio: false, duration_s: 200 },
  { id: 'sB', title: 'Beta', artist: null, needs_audio: true, duration_s: null },
  { id: 'sC', title: 'Gamma', artist: null, needs_audio: false, duration_s: 100 },
] };
const sec = (id, o = {}) => ({ id, name: id, target_speed: 100, counts_toward_readiness: true, full_song: false, ...o });
const songA = {
  id: 'sA', title: 'Alpha', readiness: { ratio: 0.9, intervals: [] },
  sections: [sec('whole-song', { full_song: true }), sec('solo'), sec('verse')],
};
const progA = { sections: [
  { id: 'whole-song', reached: 0.4, reps: 12, last_practised: '2026-12-20T10:00:00+00:00' },
  { id: 'solo', reached: 1.0, reps: 5, last_practised: '2026-11-01T10:00:00+00:00' },
  { id: 'verse', reached: 0.5, reps: 2, last_practised: null },
] };
const songC = { id: 'sC', title: 'Gamma', readiness: { ratio: 0.5, intervals: [] }, sections: [sec('whole-song', { full_song: true })] };
const progC = { sections: [{ id: 'whole-song', reached: 0, reps: 0, last_practised: null }] };

const details = [
  { entry: setlist.entries[0], meta: songList.songs[0], song: songA, progress: progA },
  { entry: setlist.entries[1], meta: songList.songs[1], song: null, progress: null },
  { entry: setlist.entries[2], meta: songList.songs[2], song: songC, progress: progC },
];

test('weeksToGig: whole weeks, never negative, null without a date', () => {
  assert.equal(weeksToGig('2027-01-18', NOW), 4);
  assert.equal(weeksToGig('2026-12-01', NOW), 0);
  assert.equal(weeksToGig(null, NOW), null);
});

test('a bound row carries readiness, section counts, the newest practice and the full-song reps', () => {
  const row = composeRow(details[0], NOW);
  assert.equal(row.slug, 'sA', 'the song id travels in `slug`');
  assert.equal(row.entry_id, 'e1');
  assert.equal(row.readiness, 0.9);
  assert.equal(row.section_count, 2, 'the full_song section is a counter, not a section');
  assert.equal(row.sections_under_target, 1, 'verse reached 0.5; solo reached 1.0');
  assert.equal(row.last_practised, '2026-12-20T10:00:00+00:00');
  assert.equal(row.is_cold, false);
  assert.equal(row.full_song_reps, 12);
  assert.equal(row.shift, -1, 'the entry\'s resolved shift VALUE, not the {value, source} object');
});

test('cold means >14 days idle AND readiness above 0.8', () => {
  const cold = composeRow({ ...details[0], progress: { sections: [
    { id: 'solo', reached: 1, reps: 1, last_practised: '2026-11-01T00:00:00+00:00' },
  ] } }, NOW);
  assert.equal(cold.is_cold, true);
  const lowReadiness = composeRow({ ...details[0], song: { ...songA, readiness: { ratio: 0.5 } }, progress: { sections: [
    { id: 'solo', reached: 1, reps: 1, last_practised: '2026-11-01T00:00:00+00:00' },
  ] } }, NOW);
  assert.equal(lowReadiness.is_cold, false);
});

test('a song that needs audio is a placeholder row with null readiness', () => {
  const row = composeRow(details[1], NOW);
  assert.equal(row.needs_audio, true);
  assert.equal(row.readiness, null);
  assert.equal(row.title, 'Beta');
});

test('a bound song whose numbers could not be read is a zero row, not "needs audio"', () => {
  const row = composeRow({ ...details[0], song: null, progress: null }, NOW);
  assert.equal(row.needs_audio, false);
  assert.equal(row.readiness, 0);
});

test('next up ranks by (1-reached) + cold, skips full_song, and ignores needs-audio songs', () => {
  const top = pickNextUp(details, NOW);
  // verse: gap 0.5 + never practised -> cold 1.0 = 1.5; solo: 0 + (50d -> capped 1.0) = 1.0
  assert.equal(top.section_id, 'verse');
  assert.equal(top.song_slug, 'sA');
  assert.equal(top.song_title, 'Alpha');
  assert.equal(top.score, 1.5);
  assert.equal(pickNextUp([details[1]], NOW), null);
  assert.equal(pickNextUp([details[2]], NOW), null, 'a song with only a full_song section has nothing to rank');
});

test('the payload: counts, playing time over bound songs only, weeks, role and version', () => {
  const dash = composeDashboard({ setlist, details, now: NOW });
  assert.equal(dash.song_count, 3);
  assert.equal(dash.needs_audio_count, 1);
  assert.equal(dash.total_duration_s, 300, 'the needs-audio song adds nothing');
  assert.equal(dash.weeks_to_gig, 4);
  assert.equal(dash.songs_at_target, 0);
  assert.equal(dash.role, 'owner');
  assert.equal(dash.version, 4);
  assert.equal(dash.rows.length, 3);
  assert.equal(dash.rows[0]._counting, undefined, 'no scratch fields leak');
});

test('a setlist is at target for a song when it has sections and none is under', () => {
  const allDone = { ...details[0], progress: { sections: [
    { id: 'solo', reached: 1, reps: 1, last_practised: null }, { id: 'verse', reached: 1, reps: 1, last_practised: null },
  ] } };
  const dash = composeDashboard({ setlist, details: [allDone], now: NOW });
  assert.equal(dash.songs_at_target, 1);
});

test('buildDashboardPayload asks the hosted endpoints: setlist, songs, then song + progress per bound entry', async () => {
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    if (path === '/setlists/sl1') return setlist;
    if (path === '/songs') return songList;
    if (path === '/songs/sA?setlist=sl1') return songA;
    if (path === '/songs/sA/progress') return progA;
    if (path === '/songs/sC?setlist=sl1') return songC;
    if (path === '/songs/sC/progress') return progC;
    throw new Error(`unexpected ${path}`);
  };
  const dash = await buildDashboardPayload(get, 'sl1', NOW);
  assert.equal(dash.rows.length, 3);
  assert.ok(!asked.some((p) => p.includes('sB')), 'no per-song calls for a song that needs audio');
  assert.equal(asked.length, 6);
});

test('one unreadable song does not take the dashboard down', async () => {
  const get = async (path) => {
    if (path === '/setlists/sl1') return setlist;
    if (path === '/songs') return songList;
    if (path.startsWith('/songs/sA')) throw new Error('boom');
    if (path === '/songs/sC?setlist=sl1') return songC;
    return progC;
  };
  const warn = console.warn; console.warn = () => {};
  try {
    const dash = await buildDashboardPayload(get, 'sl1', NOW);
    assert.equal(dash.rows[0].readiness, 0);
    assert.equal(dash.rows[2].readiness, 0.5);
  } finally { console.warn = warn; }
});

await pending;
