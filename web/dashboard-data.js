// web/dashboard-data.js — the dashboard's payload, composed in the browser from the hosted
// API (docs/09 task 2.9).
//
// The local server answered `GET /api/setlist/<slug>` with one ready-made payload (rows,
// next-up, weeks to the gig, ...). The hosted `GET /setlists/{id}` is the setlist and its
// entries only (task 3.1), so the screen's numbers are assembled here from endpoints that
// exist: the setlist, `GET /songs` (needs-audio, durations), and per bound entry the song
// payload (`?setlist=` resolves its shift) and `GET /songs/{id}/progress` (per-section
// reached / last practised). It is 2N+2 requests for N songs, fine for a setlist and the
// obvious thing to move server-side if it ever is not; the SHAPE returned is exactly what
// screens/dashboard.js already rendered, so only its endpoints changed.
//
// Nothing here measures anything new: every number is one the server already computed
// (readiness ratio, section `reached`, `last_practised`), combined the way server.py's
// `_setlist` combined them. The one piece of arithmetic ported rather than read is the
// next-up score, `practice.next_up_from`'s formula with config.Defaults' weights, because
// no hosted endpoint ranks sections yet. It leaves out the next-gig term (needs every
// OTHER setlist's date) -- an honest omission, see `NEXT_UP_WEIGHTS`.
//
// Pure apart from `buildDashboardPayload`'s fetches (injected), so it runs under node.

export const COLD_DAYS = 14; // practice.COLD_DAYS
export const COLD_REACHED_THRESHOLD = 0.8; // practice.COLD_REACHED_THRESHOLD
// config.Defaults weight_gap / weight_cold. weight_gig applies only to the soonest-dated
// setlist of ALL the user's setlists and is dropped here; it lifts every section of a
// setlist equally, so it never changes which section ranks first WITHIN one.
export const NEXT_UP_WEIGHTS = { gap: 1.0, cold: 1.0 };

const DAY_MS = 86400000;

function daysBetween(now, iso) {
  return Math.max(0, (now.getTime() - new Date(iso).getTime()) / DAY_MS);
}

/** The newest ISO timestamp in *list* (ISO-8601 strings with a zone compare by value). */
function latest(list) {
  let best = null;
  for (const iso of list) {
    if (iso && (best === null || new Date(iso) > new Date(best))) best = iso;
  }
  return best;
}

/** Whole weeks from *now* to the setlist's date, or null with no date (server.py's rule). */
export function weeksToGig(dateStr, now) {
  if (!dateStr) return null;
  // Calendar days, like server.py's `(date - today).days`: the time of day must not shave a week.
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((new Date(`${dateStr}T00:00:00Z`).getTime() - today) / DAY_MS);
  return Math.max(0, Math.floor(days / 7));
}

/** One dashboard row, from an entry and whatever was fetched for it. */
export function composeRow(detail, now) {
  const { entry, meta, song, progress } = detail;
  const shift = entry.shift && typeof entry.shift === 'object' ? entry.shift.value : (entry.shift ?? 0);
  const base = {
    slug: entry.song_id, // the song ID; the screens' field name for "which song" is unchanged
    entry_id: entry.id,
    title: (meta && meta.title) || entry.title || entry.song_id,
    artist: (meta && meta.artist) || entry.artist || null,
    shift,
  };
  if (!meta || meta.needs_audio) {
    return {
      ...base, needs_audio: true, readiness: null, section_count: 0, sections_under_target: 0,
      last_practised: null, is_cold: false, full_song_reps: 0,
    };
  }
  if (!song || !progress) {
    // Bound, but its numbers could not be read: a real row at zero, not a lie of "needs audio".
    return {
      ...base, needs_audio: false, readiness: 0, section_count: 0, sections_under_target: 0,
      last_practised: null, is_cold: false, full_song_reps: 0,
    };
  }
  const reachedById = new Map(progress.sections.map((s) => [s.id, s]));
  const counting = song.sections.filter((s) => s.counts_toward_readiness !== false && !s.full_song);
  const underTarget = counting.filter((s) => (reachedById.get(s.id)?.reached ?? 0) < 1).length;
  const last = latest(progress.sections.map((s) => s.last_practised));
  const readiness = song.readiness.ratio;
  const isCold = last !== null
    && daysBetween(now, last) > COLD_DAYS
    && readiness > COLD_REACHED_THRESHOLD;
  // The dashboard's full-song counter: the default whole-song entry first, else any full_song one.
  const fullSong = song.sections.find((s) => s.full_song && s.id === 'whole-song')
    ?? song.sections.find((s) => s.full_song);
  return {
    ...base,
    needs_audio: false,
    readiness,
    section_count: song.sections.filter((s) => !s.full_song).length,
    sections_under_target: underTarget,
    last_practised: last,
    is_cold: isCold,
    full_song_reps: fullSong ? (reachedById.get(fullSong.id)?.reps ?? 0) : 0,
    _counting: counting.length,
  };
}

/** practice.next_up_from over what was fetched: the highest-scoring non-full-song section. */
export function pickNextUp(details, now) {
  let best = null;
  for (const { meta, song, progress } of details) {
    if (!meta || meta.needs_audio || !song || !progress) continue;
    const progressById = new Map(progress.sections.map((s) => [s.id, s]));
    for (const section of song.sections) {
      if (section.full_song) continue;
      const p = progressById.get(section.id);
      const reached = p ? p.reached : 0;
      const gap = (1 - reached) * NEXT_UP_WEIGHTS.gap;
      const coldRatio = p && p.last_practised
        ? Math.min(daysBetween(now, p.last_practised) / COLD_DAYS, 1)
        : 1;
      const score = gap + coldRatio * NEXT_UP_WEIGHTS.cold;
      if (best === null || score > best.score) {
        best = {
          song_slug: song.id, song_title: song.title, section_id: section.id,
          section_name: section.name, target_speed: section.target_speed,
          score, gap, cold: coldRatio * NEXT_UP_WEIGHTS.cold, gig: 0, reached,
        };
      }
    }
  }
  return best;
}

/** The whole dashboard payload, in the shape screens/dashboard.js renders. */
export function composeDashboard({ setlist, details, now = new Date() }) {
  const rows = details.map((d) => composeRow(d, now));
  const needsAudio = rows.filter((r) => r.needs_audio).length;
  const songsAtTarget = rows.filter(
    (r) => !r.needs_audio && r._counting > 0 && r.sections_under_target === 0,
  ).length;
  const totalDuration = details.reduce(
    (sum, d) => sum + (d.meta && !d.meta.needs_audio ? (d.meta.duration_s ?? 0) : 0), 0,
  );
  for (const r of rows) delete r._counting;
  return {
    id: setlist.id,
    slug: setlist.id,
    name: setlist.name,
    tuning: setlist.tuning,
    date: setlist.date,
    venue: setlist.venue,
    version: setlist.version,
    role: setlist.role,
    weeks_to_gig: weeksToGig(setlist.date, now),
    song_count: rows.length,
    songs_at_target: songsAtTarget,
    needs_audio_count: needsAudio,
    total_duration_s: totalDuration,
    next_up: pickNextUp(details, now),
    rows,
  };
}

/**
 * Fetch and compose. `get(path)` is app.js's (paths relative to /api/v1).
 * A song whose payload or progress cannot be read degrades to a zero row; it never takes
 * the dashboard down with it.
 */
export async function buildDashboardPayload(get, setlistId, now = new Date()) {
  const id = encodeURIComponent(setlistId);
  const [setlist, list] = await Promise.all([get(`/setlists/${id}`), get('/songs')]);
  const metaById = new Map(list.songs.map((s) => [s.id, s]));
  const details = await Promise.all(setlist.entries.map(async (entry) => {
    const meta = metaById.get(entry.song_id) ?? null;
    if (!meta || meta.needs_audio) return { entry, meta, song: null, progress: null };
    const song_id = encodeURIComponent(entry.song_id);
    try {
      const [song, progress] = await Promise.all([
        get(`/songs/${song_id}?setlist=${id}`),
        get(`/songs/${song_id}/progress`),
      ]);
      return { entry, meta, song, progress };
    } catch (err) {
      console.warn(`dashboard: could not read ${entry.song_id} (${err && err.message})`);
      return { entry, meta, song: null, progress: null };
    }
  }));
  return composeDashboard({ setlist, details, now });
}
