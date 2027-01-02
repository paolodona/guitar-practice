/**
 * screens/practice.js — the hero: speed, rep count, ring, section
 * waveform, foot strip (design/Main.dc.html, plus PracticeLeadIn.dc.html /
 * PracticeAdvance.dc.html for states B/C). D6's file.
 *
 * mount(el, payload) — app.js's contract 1. Route is
 * `#/practice/<slug>/<sectionId>`, backed by the SAME endpoint as
 * screens/song.js (GET /api/song/<slug> — there is no separate practice
 * payload; app.js's router merges `params: {slug, sectionId}` in). Full
 * shape, read from server.py's `_song` and manifest.py's models:
 *
 * {
 *   slug, title, artist, album,
 *   recording: { file, sha256, duration_s, tuning, spotify_id, source },
 *   tempo: { bpm, source, grid_offset_s, time_signature, confidence },
 *   practice: { start_speed, ladder_step, reps_to_advance, pre_roll_beats,
 *               pre_roll_every_pass, click, loop_crossfade_ms },
 *   shift: 0,                 // the effective shift for app.js's current
 *                             // setlist (0 with none set) -- resolved
 *                             // server-side from `?setlist=` (F1); see
 *                             // decision 2 for how the stepper persists
 *                             // a change back onto it.
 *   peaks_url,                // GET this; a 404 means "not built yet"
 *   sections: Array<{ id, name, start_s, end_s, snapped, target_speed,
 *     ladder_step, reps_to_advance, notes, patch, counts_toward_readiness,
 *     lane, ancestors }>,
 *   params: { slug, sectionId },
 * }
 *
 * Four scope decisions, made explicit rather than silently assumed:
 *
 * 1. Ladder state is RESUMED, not restarted. Both halves come off the
 *    song payload, each derived from the ledger server-side: which rung
 *    (`section.starting_speed_pct`, `ladder.starting_speed` over the
 *    ledger's clean counts) and how far into it (`section.clean_at_speed`,
 *    added 2026-09-06 — before it, mid-rung progress was forgotten on every
 *    mount, so three clean reps spread over two sittings never advanced
 *    anything). The rules themselves live in `web/ladder.js`, a mirror of
 *    `ladder.py` checked against it by `tests/test_ladder_mirror.py`;
 *    mirrored rather than fetched because this file cannot import a Python
 *    module.
 *
 * 2b. The header names the setlist this session belongs to and links back
 *    to it (`#/`, the dashboard — which opens on whichever setlist is
 *    current, and this route only ever carries a setlist because that same
 *    preference put it in the query string). Shown only when the song is
 *    actually in that setlist: `payload.setlist` is null otherwise, so a
 *    stale `?setlist=` names nothing rather than a set the song has been
 *    removed from. design/Main.dc.html fixes the setlist name in this
 *    header; it took until Phase 1's F1 for a real setlist to exist to
 *    name, and until now for the payload to carry its name.
 *
 * 2. Transpose (the -/= keys and a pedal here; its stepper is on the song page since
 *    2026-12-22, transpose being one value per song) drives the engine live
 *    (`engine.setSemitones`). Persistence (Phase 1, F3) is conditional on
 *    setlist context existing at all: with no "current setlist" (see
 *    app.js's `currentSetlist()` — a per-viewer localStorage preference,
 *    not part of this route), there is no setlist ENTRY to hold an
 *    override, so the stepper still works but keeps its result in memory
 *    only, exactly as before. With a current setlist, each change debounces
 *    a `POST /api/shift` (400ms, so holding the key doesn't fire one per
 *    keystroke) — fire-and-forget: a failed persist doesn't interrupt
 *    practice, since the engine and the displayed number are already
 *    correct locally regardless of whether the write lands.
 *
 * 3. Playback PROGRESS -- the ring, the waveform's clip-path, the playhead,
 *    the "Lead-in" label and the GX-100 patch timeline -- is drawn from ONE
 *    number: `engine.sourcePosition()`, where the audible output is, in
 *    SOURCE seconds. Every engine answers it (BufferEngine exactly, from its
 *    native loop's arithmetic; RealtimeEngine from the worklet's audible-frame
 *    reports) or answers null while it cannot, and then the playhead holds at
 *    the top of what will play rather than guessing. This screen keeps no
 *    position, lap duration or pre-roll clock of its own: every one it used
 *    to keep drifted from the engine's at least once.
 *    Neither path ever re-derives "was this a pass": player.js owns that
 *    exclusively and this screen never counts a rep from its own timer.
 *
 * 4. Eleven of the seventeen actions are wired here (play_pause, next_section,
 *    prev_section, speed_up, speed_down, retract_rep, confirm_clean,
 *    restart_section, transpose_up, transpose_down, help) — the ten the
 *    brief names as "at least", plus help (added live 2026-09-06: a
 *    shortcut reference overlay, built from ACTIONS + keys.js's KEY_MAP
 *    directly so it can't drift from what actually fires).
 *    The foot strip itself grew past the artboard's fixed six live
 *    2026-09-10: restart_section is now a seventh chip (Paolo: back to the
 *    section's start, keeps playing if playing, stays paused if paused —
 *    exactly what its handler below already did for the 'r' key since
 *    Phase 1) and Previous now sits left of Next, both ACTIONS' own table
 *    order (actions.js's `chip` field, not a hand-reordered copy here).
 *    Neither changes docs/05-foot-control.md's six-CC pedal vocabulary —
 *    restart_section has no CC, so "resist a seventh" still holds for the
 *    hardware; it only ever holds for the on-screen strip too. help stays
 *    the one exception hidden until invoked, so it doesn't compete with the
 *    hero for attention while playing. loop_toggle/fullscreen/nudge_start/
 *    nudge_end still have no represented control on this artboard and are
 *    left unsubscribed rather than given invented behaviour (nudge_start/
 *    nudge_end DO have a control now, but it lives on song.js's inspector —
 *    this screen has no drag-to-edit boundaries; its gear sheet (2026-12-22)
 *    draws song-mobile.js's own form and wizard, so the edit itself still
 *    has exactly one implementation).
 *
 * 5. Phase 1, G1: the wave-host's grid lines are real
 *    (`timeline.computeGrid`), replacing the fixed-pixel CSS gradient
 *    Phase 0 copied from the artboard's own static mockup — same as
 *    song.js's decision 4, which has the fuller explanation.
 *
 * FOUND LIVE 2026-09-07, fixed in this unit: a second, orphaned copy of
 * the eager engine-load-at-mount-time bug `ensureEngine()` was already
 * written to fix (see that function's own "FOUND LIVE 2026-09-06" note)
 * had survived alongside it, creating a competing, never-resumed
 * AudioContext on every mount. Removed; see the comment where it was.
 */
import { get, post, put, del, route, currentSetlist } from '../app.js';
import { confirmDialog } from '../confirm.js';
import { createOverlays, editFormHtml, wireEditForm, openWizard, editChangesPlayback, goBack } from './song-mobile.js';
import { newRepId } from '../ids.js';
import { go } from '../nav.js';
import { isCompact } from '../layout.js';
import { knownRecordingTuning } from '../tuning.js';
import { onSetlistChanged } from '../live.js';
import { practiceBanner } from '../changed-notice.js';
import { drawWave, PRACTICE_WAVE_OPTS } from '../wave.js';
import { computeGrid, drawGrid, sizeCanvas, computeSeekPosition, slicePeaksToWindow, viewX } from '../timeline.js';
import { createEngine, renderClock, renderUrl } from '../player.js';
import { Metronome } from '../metronome.js';
import { Ladder, nextRung, rungs, MIN_SPEED_PCT, MAX_SPEED_PCT } from '../ladder.js';
import { ACTIONS, on, dispatch } from '../actions.js';
import { KEY_MAP } from '../keys.js';
import { onConnectionChange } from '../midi.js';
import { resolvePatchAt, sendProgramChange, patchPosition, patchTitle } from '../gx100.js';
import { capabilities as deviceCapabilities, claimInput, gates as deviceGates, onChange as onDevicesChange, onNotice as onDeviceNotice, listPatches } from '../devices.js';

// Human-readable form of the KeyboardEvent.key values KEY_MAP uses — for
// the help overlay only; keys.js itself never needs a display label.
const KEY_LABELS = {
  ' ': 'Space', ArrowRight: '→', ArrowLeft: '←', ArrowUp: '↑', ArrowDown: '↓',
};
function keyLabel(k) { return KEY_LABELS[k] ?? k.toUpperCase(); }

// The screen's styles all live in web/css/practice.css (docs/11 D): one fluid, mobile-first
// layout, the wide-screen rules under the WIDE_QUERY media query. Nothing is injected from here.

/** True on a phone-sized viewport (portrait, or a landscape phone). The LAYOUT never asks this --
 *  practice.css's media queries do that -- only the handful of words that get shorter on a phone
 *  (renderDiscrete) and the screen wake lock. It is the app's one breakpoint, owned by
 *  web/layout.js (re-exported here for existing importers). */
export { isCompact };

/**
 * The small caption under the playback controls: what the song is transposed to (set on the song page). The recording's tuning is optional (docs/11 A),
 * so with none set this only says how far the audio is moved -- it used to call
 * `.toUpperCase()` on it unconditionally, which would have thrown inside mount().
 * @param {string|null|undefined} recordingTuning
 * @param {number} shift
 */
export function tuningCaption(recordingTuning, shift) {
  const moved = shift === 0 ? 'NOT TRANSPOSED' : `TRANSPOSED ${shift > 0 ? '+' : ''}${shift}`;
  return recordingTuning ? `TUNING ${String(recordingTuning).toUpperCase()} · ${moved}` : moved;
}

/**
 * Save the "Auto speed-up" switch. PUT /me/settings replaces each group it is sent, so the
 * whole `defaults` group is read and written back with only `auto_advance` changed.
 * @param {boolean} on
 * @param {{get: Function, put: Function}} api
 */
export async function saveAutoAdvance(on, api = { get, put }) {
  const current = await api.get('/me/settings');
  return api.put('/me/settings', { defaults: { ...(current && current.defaults), auto_advance: on } });
}

/**
 * The line under the speed and reps: the next speed and who moves to it. With auto speed-up
 * off, an earned rung waits for the person ("tap Faster", the foot strip's chip and pedal).
 * @param {{next: number|null, remaining: number, auto: boolean, ready: boolean, compact: boolean}} o
 */
export function nextSpeedHtml({ next, remaining, auto, ready, compact }) {
  if (next == null) return compact ? '' : 'Already at target speed';
  const speed = `<span class="p-accent">${next}%</span>`;
  if (ready) return `Ready for ${speed}: tap Faster when you want it`;
  const reps = `${remaining} more clean rep${remaining === 1 ? '' : 's'}`;
  return auto ? `Next speed ${speed} after ${reps}` : `Ready for ${speed} after ${reps}`;
}

/** "Title · Artist", or just the title: an artist is optional, and the link used to print "null". */
export function songLinkLabel(title, artist) {
  return artist ? `${title} \u00b7 ${artist}` : String(title);
}

function secPerBeat(tempo) { return 60 / tempo.bpm; }

/**
 * The lead-in the audio ACTUALLY has, in SOURCE seconds: clock.pre_roll_seconds
 * + manifest.effective_pre_roll_beats, then clamped to what exists before
 * start_s exactly as clock.Render.effective_pre_roll_s / renderClock do. 0 with
 * no tempo (never a divide-by-zero).
 *
 * FOUND LIVE 2026-09-26, for-my-grana/46b90340 (start_s 0.0) at 65%: unclamped,
 * the playhead held in "Lead-in" for 3.3s over a render with no lead-in, then
 * trailed the audio by that much all lap.
 */
export function sectionPreRollSourceSeconds(section, payload) {
  if (!(payload.tempo.bpm > 0)) return 0;
  const beats = section.lead_in_beats ?? payload.practice.pre_roll_beats;
  return Math.max(0, Math.min(beats * secPerBeat(payload.tempo), section.start_s));
}

/**
 * The ring/playhead fraction and the lead-in flag for a SOURCE-seconds
 * position -- the whole of what the screen draws from the engine's clock.
 * @param {number} sourceS
 * @param {{start_s: number, end_s: number}} section
 * @returns {{p: number, leadIn: boolean}}
 */
export function progressAt(sourceS, section) {
  const span = section.end_s - section.start_s;
  if (sourceS < section.start_s) return { p: 0, leadIn: true };
  if (!(span > 0)) return { p: 0, leadIn: false };
  return { p: Math.min(1, (sourceS - section.start_s) / span), leadIn: false };
}

function beatsPerBar(tempo) {
  const n = parseInt(String(tempo.time_signature).split('/')[0], 10);
  return Number.isFinite(n) && n > 0 ? n : 4;
}
function barOf(t, tempo) {
  const totalBeats = (t - tempo.grid_offset_s) / secPerBeat(tempo);
  return Math.floor(totalBeats / beatsPerBar(tempo)) + 1;
}
function beatOf(t, tempo) {
  const totalBeats = (t - tempo.grid_offset_s) / secPerBeat(tempo);
  const bpb = beatsPerBar(tempo);
  return (((Math.floor(totalBeats) % bpb) + bpb) % bpb) + 1;
}
function barBeatLabel(t, tempo) { return `${barOf(t, tempo)}.${beatOf(t, tempo)}`; }

/** order() mirrored client-side (start_s, -duration) — display/navigation
 *  order only, matching sections.py's rule; never used to derive
 *  containment (that arrives pre-computed as lane/ancestors). */
function orderSections(sections) {
  return [...sections].sort((a, b) => a.start_s - b.start_s || (b.end_s - b.start_s) - (a.end_s - a.start_s));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Group Q, Q1: self-hosted inline SVG icons for the six foot actions ----
// No icon font, no CDN — this repo's own "no network at runtime" rule, the
// same reason the fonts are vendored (see docs/00-spec.md). Lifted VERBATIM
// from design/Main.dc.html's own six chip icons, not re-derived: play/skip-
// forward/skip-back triangles for CC80-82, stacked chevron-up/down for
// faster/slower (CC83/84), and a distinct undo-arc for retract (CC85) —
// deliberately unlike the skip-back triangle, so the two are never confused
// from normal sitting distance (the artboard's own reasoning, restated at
// the manual gate in this phase's own checklist).
const PLAY_ICON = '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M7 5.2v11.6l10-5.8z" fill="#9CAAA4"/></svg>';
// Swapped in live on the engine's actual playing state (never a static play
// glyph) — see play_pause()'s own handler below, which is the one place
// `playing` actually changes.
const PAUSE_ICON = '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="5" y="4.5" width="4" height="13" rx="1" fill="#9CAAA4"/><rect x="13" y="4.5" width="4" height="13" rx="1" fill="#9CAAA4"/></svg>';

/**
 * The metronome toggle's icon (2026-09-12). Self-hosted inline SVG like
 * every other icon here — no icon font, no CDN, this repo's own "no
 * network at runtime" rule. `currentColor` rather than the hard-coded
 * #9CAAA4 the foot icons use, so the button's own colour drives it and
 * the accent lights the whole glyph when it is on.
 *
 * A metronome, drawn as one: the tapered case, the pendulum rod leaning
 * off-centre, and the weight on it. Deliberately not a musical note (that
 * reads as "audio") and not a stopwatch (that reads as "timer").
 */
/** The top bar's gear: this section's settings, playback and the section itself in one sheet. */
const GEAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">'
  + '<circle cx="12" cy="12" r="3.2"/>'
  + '<path d="M10.3 2.8h3.4l.5 2.6 1.6.9 2.5-.9 1.7 2.9-2 1.8v1.8l2 1.8-1.7 2.9-2.5-.9-1.6.9-.5 2.6h-3.4l-.5-2.6-1.6-.9-2.5.9-1.7-2.9 2-1.8v-1.8l-2-1.8 1.7-2.9 2.5.9 1.6-.9z"/>'
  + '</svg>';

const METRONOME_ICON = '<svg width="20" height="20" viewBox="0 0 22 22" aria-hidden="true">'
  + '<path d="M8.4 3h5.2l3.1 16H5.3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>'
  + '<path d="M11 4.4 8.3 15.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
  + '<rect x="8.4" y="8.6" width="3.6" height="1.9" rx="0.6" fill="currentColor" transform="rotate(-13 10.2 9.6)"/>'
  + '</svg>';

/**
 * One icon per foot-strip chip (`ACTIONS` entries with `chip: true`) — a
 * completeness test (web/tests/test_foot_icons.mjs) asserts every such
 * entry has a matching key here, same "one action table" discipline
 * actions.js's own module doc already applies to CCs: an icon silently
 * missing for a real chip is the same class of bug as a missing one.
 * `play_pause`'s own entry is `PLAY_ICON` (the paused default);
 * `renderFootIcon` below is what actually swaps it live.
 * @type {Record<string, string>}
 */
export const FOOT_ICONS = {
  play_pause: PLAY_ICON,
  // restart_section: Material Design's "replay" glyph (fill, not stroke,
  // like PLAY_ICON/PAUSE_ICON above — it pairs with playback, not with
  // navigation or undo) — deliberately not a mirror of prev_section's
  // skip-back triangle, which reads as "a different section", not "the
  // top of this one".
  restart_section: '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="#9CAAA4" d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>',
  next_section: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M4.5 5v12l8.5-6z" fill="#9CAAA4"/><rect x="14.5" y="5" width="2.6" height="12" rx="1" fill="#9CAAA4"/></svg>',
  prev_section: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="4.9" y="5" width="2.6" height="12" rx="1" fill="#9CAAA4"/><path d="M17.5 5v12l-8.5-6z" fill="#9CAAA4"/></svg>',
  speed_up: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">'
    + '<path d="M5 10l6-5 6 5" fill="none" stroke="#9CAAA4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="M5 15l6-5 6 5" fill="none" stroke="#9CAAA4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  speed_down: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">'
    + '<path d="M5 7l6 5 6-5" fill="none" stroke="#9CAAA4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="M5 12l6 5 6-5" fill="none" stroke="#9CAAA4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  // An X: "that one didn't count" (Paolo, 2026-12-22 -- the circular undo
  // arrow it replaced "doesn't quite mean anything"). Two strokes, well
  // inside `0 0 22 22` with the round caps (web/tests/test_foot_icons.mjs
  // checks the geometry against the viewBox, #7).
  retract_rep: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">'
    + '<path d="M5.5 5.5L16.5 16.5" fill="none" stroke="#9CAAA4" stroke-width="2.2" stroke-linecap="round"/>'
    + '<path d="M5.5 16.5L16.5 5.5" fill="none" stroke="#9CAAA4" stroke-width="2.2" stroke-linecap="round"/></svg>',
};

// Phase 1.5, P2's pure half moved to timeline.js 2026-09-06 (see that
// module's own doc on computeSeekPosition): screens/song.js needed the
// identical scale-aware click->source-seconds math for its own waveform
// seek, and this repo's rule is one home per shared pixel<->time
// conversion, not a second copy per screen. Imported above (alongside
// computeGrid/drawGrid/sizeCanvas) so `seekToClientX` below can actually
// call it, and re-exported here so web/tests/test_practice_seek.mjs's
// existing import path keeps working unchanged. A bare `export { x } from
// 'mod'` re-export does NOT bind a local name — omitting the import above
// left `seekToClientX` throwing `ReferenceError: computeSeekPosition is not
// defined` at every click, caught live 2026-09-06.
export { computeSeekPosition };

// Phase 2, K1: the client-side ladder mirror that used to live here (a
// local rungs()/nextRung() pair) has moved to web/ladder.js, which owns
// the whole of it now -- the rules, the auto-confirm default, and the
// rule that a rung only ever changes at a loop boundary. It is checked
// against src/woodshed/ladder.py itself by tests/test_ladder_mirror.py,
// which is what a mirror needs to stay one.
// 40-140%, from ladder.js (Paolo plays faster than the record on purpose).
// Ladder auto-advance is unaffected: nextRung()/rungs() only ever return
// values up to cfg.targetSpeed, so pressing speed_up past the target never
// counts toward or changes what "at target" means, and clean reps above it
// still just log at whatever speedPct actually was.
function clampSpeed(v) { return Math.min(MAX_SPEED_PCT, Math.max(MIN_SPEED_PCT, v)); }
function clampShift(v) { return Math.min(6, Math.max(-6, Math.round(v))); }

/**
 * The rung the current speed should advance toward, or null when there is
 * none to show -- either because `speedPct` has already reached
 * `cfg.targetSpeed`, or because the section has no rung ladder at all
 * (`cfg.startSpeed >= cfg.targetSpeed`, `rungs()` collapsing to the single
 * element `[targetSpeed]`). That second case is deliberate and separate
 * from ladder.js's own `nextRung`: a section configured to start AND end
 * at the same speed (e.g. a `full_song` "whole song" entry practiced flat
 * at 100%) was still showing "Next rung 100% after 3 more clean reps" the
 * moment the dial was nudged below target -- technically the only rung
 * `nextRung` could find, but a nonsensical thing to call a rung when the
 * section was never laddered in the first place (Paolo, 2026-09-26).
 * @param {number} speedPct
 * @param {import('../ladder.js').LadderConfig} cfg
 * @returns {number | null}
 */
export function rungHint(speedPct, cfg) {
  if (rungs(cfg).length <= 1) return null;
  return nextRung(speedPct, cfg);
}

/**
 * Turn one engine 'error' event into the one line the status bar shows for
 * it. Exported and pure for the same reason statusBarState is: player.js
 * fires this same event for three unrelated failures (a render that will
 * never build, a play() the browser silently blocked, RealtimeEngine's
 * worklet crashing), told apart here only by the Error's own message --
 * there is no `detail.kind`, so a message match is what there is -- and
 * each deserves a different sentence: the first two leave the recording
 * still audible at the last speed that worked, the third does not.
 * @param {Error|undefined} error
 * @returns {string}
 */
export function describeEngineError(error) {
  const message = (error && error.message) || '';
  if (/AudioContext stuck suspended/.test(message)) {
    return 'playback was blocked by the browser — press play again';
  }
  if (/AudioWorkletProcessor crashed/.test(message)) {
    return 'the audio engine crashed — reload to keep practising';
  }
  return 'that render failed — still practising the last speed that worked';
}

/**
 * #6: the ONE status bar's text, precedence made explicit rather than left
 * to whichever handler last wrote a shared string -- the issue's own
 * request. Exported, pure, and free of mount()'s closures for the same
 * reason restartTargetS/computeSeekPosition are: real branching logic
 * worth testing directly, without a DOM.
 *
 * Consolidates what used to be two independent indicators (the render/
 * separation-wait popover, commit 3cb403c, and guitarStatusEl's own corner
 * caption next to the "Guitar only" toggle). Most urgent first:
 *
 *   1. An active render/separation wait -- names what is actually
 *      building. The most specific, most actionable fact: it explains
 *      exactly why the audio doesn't yet match the screen (the OLD render
 *      keeps playing audibly while the new one builds). Outranks
 *      everything below.
 *   2. `swapWaiting` -- the render is DONE (no wait above to show) but the
 *      ghosted number still disagrees with what's audible: a decoded
 *      buffer is queued in `_pendingSwap`, waiting for the current loop to
 *      finish its lap (CLAUDE.md invariant 9 -- the swap is anchored to the
 *      loop's own seam, never mid-phrase). On a long section that wait can
 *      be most of a minute with nothing above saying so once the fetch/
 *      decode ends -- FOUND LIVE 2026-09-13, Paolo: "it is showing solid
 *      orange after a reload, so the render clearly finished, but the
 *      status bar said nothing the whole time I was staring at a ghost
 *      number." Names the one way out that doesn't require waiting: Restart
 *      now adopts a pending swap instead of discarding it (same fix as
 *      pause()'s #4), so this is not just a diagnosis, it's true.
 *   3. `engineError` -- a render that FAILED, or a play() the browser
 *      silently blocked. Ranked directly under the two above rather than
 *      above them: a fresh press already superseding the one that failed is
 *      more relevant than a stale complaint about the press before it, and
 *      the caller clears `engineError` itself the moment a new attempt
 *      starts (see practice.js's 'rendering' listener) so the two are
 *      never both true for the same press. Before this existed, a failed
 *      render only ever reached `console.error` -- the screen kept
 *      showing the old, unfulfillable target with no visible sign
 *      anything had gone wrong once the wait above ended (by failing).
 *   4. Demucs not installed -- a persistent capability notice. Ranked
 *      above guitarBusy exactly as the pre-#6 corner caption always did
 *      (the two are mutually exclusive in practice: toggleGuitarOnly()
 *      early-returns when demucs is unavailable, so guitarBusy can never
 *      become true then anyway).
 *   5. guitarBusy -- a guitar/mix source swap in flight that did NOT need
 *      a build (a warm cache), so no 'rendering' event ever fired for it.
 *   6. The realtime-engine fallback notice -- purely informational
 *      (docs/03-audio-engine.md: a real-time stretcher is a real
 *      fallback, not a failure), so it ranks last.
 *
 * `data-midi-status` (the foot-pedal connectivity caption) stays OUT of
 * this entirely -- Paolo's own call, resolving #6's open question: ambient
 * connectivity state is a different kind of thing from a transient
 * operation notice.
 * @param {{renderStage: string|null, detail: string, guitarBusy: boolean,
 *           demucsAvailable: boolean, engineKind: string, engineError?: string,
 *           swapWaiting?: boolean}} state
 * @returns {{text: string, showProgress: boolean}} showProgress is true
 *   only for an active render/separation wait -- the indeterminate bar
 *   never showed for the other cases, even before #6, and does not show
 *   for `swapWaiting` either: there is nothing left building, only a seam
 *   left to reach, and a bar that looked like a render in progress would
 *   say the wrong thing about what's actually happening.
 */
/**
 * What the status bar says when the browser refused to start audio on its own (docs/11 A,
 * "Autoplay hint"): entering the screen tries to play, a browser without enough engagement
 * history for this site keeps the AudioContext suspended, and mount() rolls back to paused.
 * Without a line saying so that looked like a broken page. The words name the gesture that
 * works on this layout: a tap on a phone, the Space key or a click on a desktop.
 */
export function autoplayHintText(compact) {
  return compact ? 'Tap Play to start' : 'Press Space or click Play to start';
}

export function statusBarState({
  renderStage, detail, guitarBusy, demucsAvailable, engineKind, metronome, engineError, swapWaiting,
  autoplayBlocked = false, compact = false,
}) {
  const rendering = renderStage === 'separating' ? `Isolating the instrument…${detail} (first time only)`
    : renderStage === 'rendering' ? `Rendering${detail}…`
    : '';
  // The metronome's own three sayable states, ranked directly under an
  // active render wait: 'fitting' is a wait like the two above it (about a
  // second, once per section, and the toggle looks stuck without it), and
  // the other two are the toggle explaining why it just turned itself
  // back off -- which it must, because a metronome that silently does
  // nothing is worse than one that says it cannot.
  const metronomeText = metronome === 'fitting' ? 'Finding this section’s beats…'
    : metronome === 'none' ? 'no clear pulse in this section — metronome off'
    : metronome === 'no-cache' ? 'metronome needs the render cache — not the live stretcher'
    : '';
  const text = rendering
    || (swapWaiting ? `Rendered${detail} — swaps at the next lap, or press Restart now` : '')
    || engineError
    || (autoplayBlocked ? autoplayHintText(compact) : '')
    || metronomeText
    || (guitarBusy ? 'separating…' : '')
    || (engineKind === 'realtime' ? 'live stretch — no render cache' : '');
  return { text, showProgress: !!rendering || metronome === 'fitting' };
}

/**
 * Whether the metronome control is shown at all, whether it can be
 * pressed, and what it says it is. Pure and exported for the same reason
 * `statusBarState` is: this is the branching worth testing, and there is
 * no DOM here to press a button in.
 *
 * Two rules, both deliberate:
 *
 *  - **Not on the whole-song section.** Paolo's own call, and it follows
 *    from what that entry is (manifest.Section.full_song: a rep counter
 *    for the whole recording, not a practice target). The whole point of
 *    the metronome is that a section gets its OWN tempo measured; a
 *    five-minute span is exactly the case where one tempo is a fiction.
 *  - **Not on the real-time engine.** That engine has no honest position
 *    (see decision 3 above) -- only the worklet's read pointer, which
 *    leads the audible output by however much the stretcher is holding.
 *    Clicking against it would be confidently wrong by a variable margin,
 *    which is worse than saying so.
 *
 * `multiplier` (1, 2 or 4) only matters while `state === 'on'`: the press
 * cycles off -> 1x -> 2x -> 4x -> off, all riding the ONE beat fit
 * (`subdivideBeats` in metronome.js subdivides it; nothing is re-fetched or
 * re-fit going from one rung of the cycle to the next), so a slow section
 * that made the plain click too far apart to lock onto has somewhere to go
 * without leaving the measured pulse.
 *
 * @param {{section: {full_song?: boolean}, engineKind: string|null, state: string,
 *           multiplier?: number}} args
 */
export function metronomeControl({
  section, engineKind, state, multiplier = 1,
}) {
  const shown = !section.full_song;
  const enabled = shown && engineKind !== 'realtime' && state !== 'fitting';
  const pressed = state === 'on';
  // '' at 1x, same as the toggle read before the multiplier existed: the
  // plain click doesn't need a badge, only a faster one does.
  const label = pressed && multiplier > 1 ? `${multiplier}×` : '';
  return {
    shown,
    enabled,
    pressed,
    label,
    title: !shown ? 'The whole-song entry has no single tempo to click'
      : engineKind === 'realtime' ? 'Metronome needs the render cache (m)'
      : state === 'fitting' ? 'Finding this section’s beats…'
      : pressed ? `Metronome on${multiplier > 1 ? ` — ${multiplier}× this section’s beats` : ` — this section’s own beats`} (m)`
      : 'Metronome (m)',
  };
}

const RING_R = 136;
const RING_CIRC = 854; // 2*pi*136 rounded, per the design system's own arithmetic

/**
 * @param {HTMLElement} el
 * @param {any} payload - GET /api/song/<slug> body + {params:{slug,sectionId}}
 * @returns {() => void} unmount
 */
export function mount(el, payload) {
  const section = payload.sections.find((s) => s.id === payload.params.sectionId);

  // One fluid page on every width (docs/11 D). Until then a desktop got a fixed 1920x1080
  // artboard scaled with a transform, and a phone got the same markup overridden back into a
  // fluid page; web/css/practice.css is now mobile-first and a wide screen only adds room.
  // `stage` holds the page and everything that floats over it (the live banner, the sheets);
  // `root` is the page itself, whose markup is written once below.
  const stage = document.createElement('div');
  stage.className = 'ws-practice-stage';
  el.appendChild(stage);

  const root = document.createElement('div');
  root.className = 'ws-practice';
  stage.appendChild(root);

  if (!section) {
    root.innerHTML = `<div class="p-missing">
      No section ${escapeHtml(payload.params.sectionId ?? '')} on ${escapeHtml(payload.slug)}.</div>`;
    return function unmount() {};
  }

  // Task 3.5: while I practise, another member's change to this setlist (the owner removed
  // this song, changed its defaults, changed the tuning, deleted the setlist) is a banner and
  // nothing else. It never reloads the screen, never touches the engine, and the loop keeps
  // playing; what changed is picked up the next time the song is opened. It sits on the stage,
  // not in `root`, because root's markup is rewritten below and the banner must outlive that.
  const liveBanner = document.createElement('div');
  liveBanner.setAttribute('role', 'status');
  liveBanner.style.cssText = 'position:fixed;top:calc(8px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:60;'
    + 'width:max-content;max-width:min(94vw,720px);gap:14px;align-items:center;padding:10px 16px;border-radius:5px;'
    + 'background:var(--surface,#131B19);border:1px solid var(--accent-dim,#8A5C29);'
    + "color:var(--ink,#E8EEEB);font:15px Archivo,'Helvetica Neue',Arial,sans-serif";
  const liveBannerText = document.createElement('span');
  const liveBannerClose = document.createElement('button');
  liveBannerClose.type = 'button';
  liveBannerClose.textContent = 'Dismiss';
  liveBannerClose.style.cssText = 'background:none;border:1px solid var(--line,#26302E);border-radius:4px;'
    + 'color:var(--ink-2,#9CAAA4);font:inherit;font-size:13px;padding:3px 10px;cursor:pointer';
  // display is set here and never in the cssText above: an inline display beats the [hidden]
  // attribute, which showed an empty banner permanently (found live 2026-12-21).
  function setLiveBannerVisible(visible) {
    liveBanner.hidden = !visible;
    liveBanner.style.display = visible ? 'flex' : 'none';
  }
  setLiveBannerVisible(false);
  liveBannerClose.addEventListener('click', () => setLiveBannerVisible(false));
  liveBanner.append(liveBannerText, liveBannerClose);
  stage.appendChild(liveBanner);
  const offLiveBanner = onSetlistChanged((event) => {
    const banner = practiceBanner(event, {
      setlistId: payload.setlist ? payload.setlist.id : null,
      title: payload.title,
    });
    if (!banner) return;
    liveBannerText.textContent = banner.text;
    setLiveBannerVisible(true);
  });

  const cfg = {
    // Mirrors server.py's own `_section_starting_speed`/LadderConfig
    // construction exactly -- a per-section override, falling back to the
    // song's flat default. Used to stay `payload.practice.start_speed`
    // unconditionally, which disagreed with the server the moment a
    // section set its own `start_speed` (found live 2026-09-26 alongside
    // the "whole song" full_song fix: same override, same miss, just the
    // ladder-config copy of it rather than the full_song fallback).
    // An unset Start is the server's default (`default_start_speed`: 100 whole song, 60 any other
    // section, manifest.effective_start_speed); the song-level number is only an old payload's.
    startSpeed: section.start_speed ?? section.default_start_speed ?? payload.practice.start_speed,
    ladderStep: section.ladder_step ?? payload.practice.ladder_step,
    repsToAdvance: section.reps_to_advance ?? payload.practice.reps_to_advance,
    targetSpeed: section.target_speed,
  };

  // ---- mutable session state (see module doc, decisions 1 and 2) ----
  // Found live 2026-09-06, Paolo: "not all songs or sections will be
  // practiced from 50%" -- the mount speed comes from the server's
  // per-section `starting_speed_pct` (server.py's `_section_starting_speed`:
  // the earned ladder rung for an ordinary section, the last speed
  // actually practiced for a `full_song` one), NOT `cfg.startSpeed`, which
  // stays the fixed rung-sequence floor (song.practice.start_speed) that
  // `rungs()`/`nextRung()` still build from below. Falls back to
  // `cfg.startSpeed` only if an older cached payload has no such field.
  let speedPct = clampSpeed(Math.min(section.starting_speed_pct ?? cfg.startSpeed, cfg.targetSpeed));
  // K1: the ladder itself lives in web/ladder.js. `speedPct` above stays the
  // single value every render path reads (it is also allowed above
  // targetSpeed, which the ladder is not -- see clampSpeed's note), and is
  // re-synced from `ladder.speed` wherever the ladder is what moved it.
  // Auto-confirm on by default: see ladder.js's module doc for why the
  // default falls towards counting, and why that is still a human's
  // judgement rather than the tool's.
  // `clean_at_speed` comes from the server too (derived from the ledger,
  // beside `starting_speed_pct`) -- without it, mid-rung progress was
  // forgotten on every mount, so three clean reps across two sittings never
  // advanced anything. Falls back to 0 for an older cached payload.
  const ladder = new Ladder({
    cfg,
    speed: speedPct,
    cleanAtSpeed: section.clean_at_speed ?? 0,
    autoConfirm: true,
    // "Auto speed-up": the person's own setting, in the song payload (songs.py) so it is known at
    // mount. Off, an earned rung waits for the person (web/ladder.js `ready`).
    autoAdvance: payload.auto_advance !== false,
  });
  let shift = clampShift(payload.shift ?? 0);
  let repCount = 0;
  let lastRepId = null;
  let lastRepWasClean = false;
  let advancing = false; // true only during the brief "ladder advanced" flourish window
  let advanceInfo = null; // {oldSpeed, earnedAt}
  let advanceTimer = null;
  let playing = false;
  let peaks = null;
  let shiftPersistTimer = null;

  // ---- "Guitar only" toggle (Phase 1.5, S3) ----
  // Points the SAME RealtimeEngine at the isolated-guitar clip
  // (GET /api/stem/<slug>/<section>) instead of the mix (GET
  // /api/audio/<slug>) -- see player.js's computeSliceFrames doc for the
  // clip-offset coordinate conversion this implies. Not the offline
  // render cache (Phase 2, Group I / S2): that bakes in a FIXED
  // speed/semitones for looped, discrete-speed practice, which is Group
  // J's engine, not this one -- here the stretch still happens live, only
  // the SOURCE audio changes.
  // 'buffer' once the render cache is playing, 'realtime' when this
  // session fell back to the live stretcher -- shown, because a silent
  // fallback would look exactly like the render cache working and sound
  // like it isn't (a tick at the seam), which is the one thing Phase 2's
  // manual gate is listening for.
  let engineKind = null;
  // What the engine is waiting for, if anything: 'separating' while Demucs
  // isolates a guitar stem, 'rendering' while rubberband stretches, null
  // otherwise. Until this existed, pressing play before a section's render
  // was built was silence with no explanation -- and a first guitar-only
  // render is minutes of it.
  let renderStage = null;
  // A render that failed, or a play() the browser silently blocked --
  // statusBarState's own doc has the precedence. Null once whatever caused
  // it is superseded: a fresh render attempt for the SAME or a different
  // press ('rendering' firing with a stage again), or a play_pause() press
  // trying again. Never left standing after the thing it described is no
  // longer true, the same discipline renderStage/renderSpeedPct already
  // follow below.
  let engineError = null;
  // True from the moment mount()'s own autoplay attempt is rolled back (the
  // browser kept the AudioContext suspended) until the next play_pause()
  // press: the status bar says "Tap Play to start" for exactly that window
  // (autoplayHintText). Declared up here with the rest of the state that
  // renderStatusBar() reads -- see test_mount_tdz.mjs.
  let autoplayBlocked = false;
  // Which (speed, shift) renderStage is actually waiting on -- carried on
  // the SAME 'rendering' event (BufferEngine's own detail: {stage,
  // speedPct, semitones, polls}), not re-read from `speedPct`/`shift`
  // above: those may have moved again by the time the wait ends (a second
  // speed press queues a second render), and the message must name what is
  // actually building, not whatever the screen currently shows. FOUND LIVE
  // 2026-09-10, Paolo: without a number attached, "rendering…" didn't say
  // AT WHAT -- easy to assume a press had already landed when it hadn't.
  let renderSpeedPct = null;
  let renderSemitones = null;
  let guitarOnly = false;
  let guitarBusy = false; // true only while a loadSection() swap is in flight
  const demucsAvailable = payload.demucs_available !== false; // undefined degrades to "available"

  // ---- Metronome (2026-09-12) ----
  // A click on the beats THIS section actually has, played over the track,
  // for practising at 40% or against the isolated guitar -- where the rest
  // of the band is either smeared or not there at all. The beats come from
  // GET /api/beats/<slug>/<section> in SOURCE seconds and are fitted per
  // section, because the song-level tempo is one number for a whole take:
  // tutti-in-fila stores 116.04 while its sections fit 116.09, 116.59 and
  // 117.42, so a grid run out from the song's t=0 reaches the solo about
  // 0.8s late (src/woodshed/beatfit.py carries the measurements).
  //
  // Not the count-in overlay #5 removed: nothing plays before the music,
  // there is no overlay, and no click is ever written into a render.
  /** @type {import('../metronome.js').Metronome | null} */
  let metronome = null;
  /** @type {number[] | null} source seconds; null until first asked for */
  let metronomeBeats = null;
  /** 'off' | 'fitting' | 'on' | 'none' | 'no-cache' -- 'none' and
   *  'no-cache' are the toggle saying why it turned itself back off. */
  let metronomeState = 'off';
  /** 1 | 2 | 4 -- only meaningful while `metronomeState === 'on'`. The
   *  press cycles off -> 1x -> 2x -> 4x -> off (Paolo, 2026-09-12: a slow
   *  section's click can be too far apart to lock onto). Never triggers a
   *  re-fetch or a re-fit -- `subdivideBeats` (metronome.js) subdivides the
   *  SAME measured pulse, so stepping the multiplier is as free as a rung
   *  change. Reset to 1 whenever the toggle goes back to 'off', so turning
   *  it on again always starts at the plain click. */
  let metronomeMultiplier = 1;

  /**
   * How long a speed or shift press waits for the next one before the
   * engine is told about it.
   *
   * FOUND LIVE 2026-09-11, Paolo: "if I want to move the speed from 50% to
   * 80%, I do not need all the intermediate versions to be created, as my
   * target is 80% (I clicked Faster multiple times in rapid succession)".
   * Each press used to call `engine.setSpeedPct` directly, and every one of
   * those is a distinct cache key, so six presses commissioned six
   * rubberband renders on the server -- five of which nobody would ever
   * hear, all six competing for the same CPU, which is why the one that was
   * wanted took so long. Latching the target and committing once is the
   * whole fix; 350ms is longer than a burst of clicks and shorter than a
   * deliberate second press.
   *
   * Only the BUFFER engine pays for a press. On the real-time stretcher a
   * ratio change is a message to a worklet, so it is applied immediately
   * and this never runs -- debouncing there would add lag for nothing.
   *
   * The ladder's OWN auto-advance (onPass, below) does not go through this
   * debounce at all: it is one deliberate value decided once, at a pass,
   * never a burst of clicks to coalesce, and 350ms of waiting on top of
   * `_scheduleSwap`'s own seam search was the other half of FOUND LIVE
   * 2026-09-13's bug (see `atSeam` on `_changeRender`) -- by the time a
   * debounced commit reached the engine, the seam it could still have
   * caught was already gone, and the only one left was a full lap later.
   */
  const SPEED_COMMIT_MS = 350;
  let speedCommitTimer = null;
  let shiftCommitTimer = null;

  function commitSpeed() {
    clearTimeout(speedCommitTimer);
    if (!engineReady) return;
    if (engineKind === 'realtime') { engine.setSpeedPct(speedPct); return; }
    // TEMP diagnostic for the 2026-09-12 "sine noise" hunt -- remove once
    // the repeat on tutti-in-fila/1431dc68@60% is understood.
    console.debug(`[practice] commitSpeed queued speedPct=${speedPct}`);
    speedCommitTimer = setTimeout(() => {
      if (engineReady) {
        console.debug(`[practice] commitSpeed firing setSpeedPct(${speedPct})`);
        engine.setSpeedPct(speedPct);
      }
    }, SPEED_COMMIT_MS);
  }

  /** The ladder's own commit, called from onPass: no debounce (this doc's
   *  own note above), and `atSeam: true` so a render that is already
   *  cached lands at the seam that just fired instead of the next natural
   *  one a full lap later (player.js's `_scheduleSwap` doc has the why). */
  function commitSpeedAtSeam() {
    clearTimeout(speedCommitTimer);
    if (!engineReady) return;
    engine.setSpeedPct(speedPct, { atSeam: true });
  }

  function commitShift() {
    clearTimeout(shiftCommitTimer);
    if (!engineReady) return;
    if (engineKind === 'realtime') { engine.setSemitones(shift); return; }
    shiftCommitTimer = setTimeout(() => {
      if (engineReady) engine.setSemitones(shift);
    }, SPEED_COMMIT_MS);
  }

  // Debounced PUT /setlists/{id}/my-overrides/{song_id} -- see module doc, decision 2.
  // No-op with no setlist context (`payload.setlist` is null unless this song has a live
  // entry in the setlist the page asked about): there is nothing to hold the override.
  function persistShift() {
    const setlist = payload.setlist ? payload.setlist.id : null;
    if (!setlist) return;
    clearTimeout(shiftPersistTimer);
    shiftPersistTimer = setTimeout(() => {
      put(`/setlists/${encodeURIComponent(setlist)}/my-overrides/${encodeURIComponent(payload.slug)}`, { shift }).catch(() => {
        // best-effort; the local display and the engine are already right
      });
    }, 400);
  }

  // The engine's three bindings, declared HERE rather than beside
  // ensureEngine() (further down, under "the engine") because
  // audibleSpeedPct() reads `engineReady`/`engine` and anything mount()
  // runs while the screen is still being built may call it. `let` is not
  // hoisted-and-initialised the way `function` is, so declaring them lower
  // down once put them in the temporal dead zone at mount: "Cannot access 'engineReady' before
  // initialization", thrown inside route()'s promise -- a blank screen and
  // one console line (FOUND LIVE 2026-09-12, Paolo). Nothing may move
  // these further down.
  let engine = null;
  let engineReady = false;
  let engineInitPromise = null;
  // FOUND LIVE 2026-09-21, Paolo, i-poohffi: navigated from the practice
  // screen to the song page's preview WHILE ensureEngine()'s async
  // construction was still in flight (a section whose render was still
  // building). unmount() ran and saw `engine` still null -- there was
  // nothing yet to destroy -- so when startEngine('hybrid') finally
  // resolved, its `engine = await ...` assignment and the play_pause
  // handler's queued `.then(() => { if (engineReady && playing)
  // engine.play(); })` both fired against a fresh AudioContext nobody had
  // told was unwanted, and it played audibly over the song page's own
  // engine. Set the moment unmount() runs; ensureEngine()'s IIFE checks it
  // the instant the engine exists and destroys it immediately rather than
  // wiring it up, so a race lands on "never played" instead of "played
  // over whatever the next screen is doing."
  let unmounted = false;

  function preRollSourceSeconds() {
    return sectionPreRollSourceSeconds(section, payload);
  }
  /**
   * The speed the room is ACTUALLY playing, which is not `speedPct` while a
   * render builds: `speedPct` is what was last pressed, and BufferEngine
   * cannot honour a press until the FLAC exists, is decoded, and the next
   * loop seam arrives. RealtimeEngine answers its own live ratio, so the
   * two are equal there and this costs nothing.
   *
   * FOUND LIVE 2026-09-11, Paolo: every playback clock below used to be
   * derived from `speedPct`, while `tick()` read the position off the
   * engine's OWN clock -- so with the screen at 80% and the engine still on
   * 50%, the playhead advanced 1.6x wrong and a waveform click landed
   * somewhere unrelated. That is CLAUDE.md's two-clock invariant broken
   * exactly the way its own note warns is silent. Every cosmetic duration
   * here now comes from the same clock `engine.position()` is measured in.
   */
  function audibleSpeedPct() {
    if (engineReady && engine && typeof engine.speedPct === 'number') return engine.speedPct;
    return speedPct;
  }

  // isolate_guitar's own clamp (separate.py): the clip it caches covers
  // [start_s - pre_roll_s, end_s], never reaching before the recording's
  // own t=0 -- this is the SAME clamp, computed client-side so
  // computeSliceFrames' clipOffsetS matches the clip the server actually
  // served, without a round trip to ask it.
  function guitarClipOffsetS() {
    return Math.max(0, section.start_s - preRollSourceSeconds());
  }

  // The one place a SectionLoad object is built -- ensureEngine()'s
  // initial load and toggleGuitarOnly()'s swap both call this, so the
  // mix/guitar shape never drifts between the two call sites.
  function sectionLoadParams() {
    return {
      sectionId: section.id,
      // The whole-recording Opus the real-time engine slices (hosted `proxy_url`). There
      // is no isolated-instrument clip hosted (`demucs_available` is false), so the
      // guitarOnly branch below is unreachable there and the stem URL is gone.
      audioUrl: payload.proxy_url ?? payload.audio_url,
      startS: section.start_s,
      endS: section.end_s,
      preRollS: preRollSourceSeconds(),
      preRollEveryPass: payload.practice.pre_roll_every_pass,
      clipOffsetS: guitarOnly ? guitarClipOffsetS() : 0,
      // The three fields BufferEngine needs on top of RealtimeEngine's
      // (Phase 2, Group J): which song's render to ask for, which source
      // it is cut from, and the crossfade already baked into it. Harmless
      // extras for RealtimeEngine, which never reads them -- one object
      // for both engines beats two that can drift apart.
      slug: payload.slug, // the song ID; renderUrl names /songs/{id}/sections/{key}/render
      crossfadeMs: payload.practice.loop_crossfade_ms,
      // Derived server-side, never stored (server.py's `_song` handler,
      // woodshed.loudness.gain_db) -- see the SectionLoad typedef in
      // player.js. Same "harmless for the other shape" note above applies.
      loudnessGainDb: payload.loudness_gain_db,
    };
  }

  function renderGuitarToggle() {
    if (!guitarToggleEl) return;
    const pressed = guitarOnly && !guitarBusy;
    guitarToggleEl.setAttribute('aria-pressed', String(pressed));
    guitarToggleEl.textContent = guitarBusy ? '…' : (guitarOnly ? 'On' : 'Off');
    guitarToggleEl.disabled = guitarBusy || !demucsAvailable;
    guitarToggleEl.style.color = pressed ? 'var(--accent,#E0913F)' : '';
    renderStatusBar();
  }

  function renderMetronomeToggle() {
    if (!metronomeToggleEl) return;
    const state = metronomeControl({
      section, engineKind, state: metronomeState, multiplier: metronomeMultiplier,
    });
    const host = metronomeToggleEl.closest('[data-metronome-control]');
    // 'flex', not '': clearing the property REMOVES the inline
    // `display:flex` the markup set, and the control falls back to block --
    // the label then sits above the button instead of beside it, which is
    // exactly what it did until a real browser was measured (2026-09-12).
    if (host) host.style.display = state.shown ? 'flex' : 'none';
    metronomeToggleEl.setAttribute('aria-pressed', String(state.pressed));
    metronomeToggleEl.disabled = !state.enabled;
    metronomeToggleEl.title = state.title;
    metronomeToggleEl.style.color = state.pressed ? 'var(--accent,#E0913F)' : '';
    metronomeToggleEl.style.opacity = state.enabled ? '' : '0.45';
    const labelEl = metronomeToggleEl.querySelector('[data-metronome-label]');
    if (labelEl) labelEl.textContent = state.label;
    renderStatusBar();
  }

  /** "at 75% speed, transpose +2" -- the (speedPct, semitones) a render/
   *  separation wait is actually FOR. Mirrors the shift-sign formatting
   *  already inlined at the tuning caption and the shift stepper's own
   *  display, below. Empty string with nothing to report (renderSpeedPct/
   *  renderSemitones start null, before any 'rendering' event has ever
   *  fired). */
  function renderDetailSuffix() {
    if (renderSpeedPct == null || renderSemitones == null) return '';
    const shiftText = `${renderSemitones > 0 ? '+' : ''}${renderSemitones}`;
    return ` at ${renderSpeedPct}% speed, transpose ${shiftText}`;
  }

  /** Same "at 75% speed, transpose +2" formatting as renderDetailSuffix, but for
   *  the swap-waiting status (below) rather than an active render wait --
   *  `renderSpeedPct`/`renderSemitones` are cleared back to nothing the
   *  moment the wait ITSELF ends (BufferEngine's `_endWait` fires the null
   *  stage with no speedPct/semitones attached), which is exactly the
   *  instant a finished-but-not-yet-swapped render needs its own detail
   *  text. `engine.targetSpeedPct`/`targetSemitones` stay put for as long as
   *  the press they name is still pending, so read the still-audible target
   *  off the engine itself rather than off a value the wait's own end just
   *  blanked. */
  function pendingSwapDetail() {
    if (!engineReady || !engine) return '';
    const spd = engine.targetSpeedPct;
    const semi = engine.targetSemitones;
    if (spd == null || semi == null) return '';
    const shiftText = `${semi > 0 ? '+' : ''}${semi}`;
    return ` at ${spd}% speed, transpose ${shiftText}`;
  }

  /** What the small status line says when it has nothing more urgent: which
   *  engine is actually making the sound. Empty for the buffer engine --
   *  that is the expected case and does not need announcing. */
  function engineStatusText() {
    return engineKind === 'realtime' ? 'live stretch — no render cache' : '';
  }

  /**
   * FOUND LIVE 2026-09-10, Paolo: the only place a render/separation wait
   * used to say anything was a small corner caption next to the "Guitar
   * only" toggle, easy to miss entirely. Missing it is not cosmetic: the
   * OLD render keeps playing audibly while the new one builds
   * (`_changeRender`'s own doc -- "keep playing what is already loaded"),
   * and the cosmetic ring/playhead estimate (module doc, decision 3) keeps
   * moving throughout, so a speed press that hasn't landed yet reads as
   * "it changed speed" when it has not -- Paolo pressed Faster and kept
   * hearing the old speed with no visible explanation.
   *
   * #6: that gap was first closed with a centred popover (commit 3cb403c),
   * then reverted for THIS -- a flat bar pinned to the bottom of the
   * screen, sliding up/down via `transform` (never `display:none`, which
   * cannot animate) and consolidating every status source this screen has
   * into the one place (statusBarState's own doc has the full precedence).
   * Not a modal (`pointer-events:none`), because the old render is still
   * audibly playing underneath it and every control still works while it
   * shows. The progress bar is deliberately indeterminate, not a
   * percentage -- `_render()`'s own doc is explicit that a real progress
   * readout does not exist (Demucs has none, and `maxPolls` is a generous
   * give-up ceiling, not an ETA); a bar computed from `polls` would be
   * exactly the fabricated measurement that doc already refuses.
   */
  function renderStatusBar() {
    if (!statusBarEl) return;
    // Nothing is building (renderStage is null -- the wait already ended)
    // but the ghosted number still disagrees with what's audible: a
    // decoded buffer is sitting in the engine's own _pendingSwap, queued
    // for the next loop seam. statusBarState's own doc (case 2) has the
    // reasoning; this is the one place that reads `engine.pending` to find
    // out, since nothing else here tracks it independently.
    const swapWaiting = !renderStage && engineReady && !!engine && engine.pending;
    const { text, showProgress } = statusBarState({
      renderStage,
      detail: swapWaiting ? pendingSwapDetail() : renderDetailSuffix(),
      guitarBusy,
      demucsAvailable,
      engineKind,
      metronome: metronomeState,
      engineError,
      swapWaiting,
      autoplayBlocked,
      compact: isCompact(),
    });
    if (statusTextEl) statusTextEl.textContent = text;
    if (statusTrackEl) statusTrackEl.style.display = showProgress ? 'block' : 'none';
    // One class, both layouts: css/practice.css fades the pill in on a phone and slides the bar
    // up from the bottom (a transform under a transition) on a wide screen.
    statusBarEl.classList.toggle('shown', !!text);
  }

  function renderEngineKind() {
    renderGuitarToggle();
    renderMetronomeToggle();
  }

  // ---- the metronome's four moving parts ----
  // ensure (an instance, on the ENGINE's context), retime (a clock that
  // moved), apply (start or stop it), toggle (the press). Nothing else in
  // this file touches web/metronome.js.

  /** The click has to be scheduled on the same AudioContext the music is
   *  playing on -- two contexts have two clocks and nothing aligns them --
   *  so this can only exist once the engine does. `position()` answers
   *  null whenever there is no honest position to give, which is what
   *  makes a paused engine (and the real-time engine, which never has one)
   *  schedule nothing rather than click into the dark. */
  function ensureMetronome() {
    if (metronome || !engineReady || engineKind !== 'buffer') return metronome;
    if (typeof engine.position !== 'function') return null;
    metronome = new Metronome(engine.ctx, () => (playing ? engine.position() : null));
    return metronome;
  }

  /** The render clock the click is currently being timed against: the
   *  AUDIBLE rung, never the pressed one, for the same reason the rep
   *  ledger uses the audible speed -- what is playing is what the beats
   *  have to line up with. */
  function metronomeClock() {
    return renderClock(sectionLoadParams(), audibleSpeedPct());
  }

  /** Re-time against a clock that has moved (a rung landed, the source
   *  swapped). The BEATS never change -- they are source seconds -- which
   *  is the whole economy of scheduling the click instead of rendering it:
   *  a speed change costs one multiplication, not a re-fit and not a
   *  second cache entry. */
  function retimeMetronome() {
    if (!metronome || !metronomeBeats || metronomeState !== 'on') return;
    metronome.setBeats(
      metronomeBeats, { startS: section.start_s }, metronomeClock(), metronomeMultiplier,
    );
  }

  function applyMetronome() {
    // Phase 1.5: transparent recovery once HybridEngine hard-cuts back to
    // the sample-exact render -- 'no-cache' only ever means "the toggle was
    // on, but the engine that was audible when we last checked couldn't
    // honour it"; once engineKind is 'buffer' again there is nothing left
    // to recover FROM, so resume rather than making Paolo re-press the
    // toggle after every uncached-rung excursion.
    if (metronomeState === 'no-cache' && engineKind === 'buffer') {
      metronomeState = 'on';
    }
    if (metronomeState !== 'on') {
      if (metronome) metronome.stop();
      renderMetronomeToggle();
      return;
    }
    if (engineKind === 'realtime') {
      metronomeState = 'no-cache';
      // FOUND LIVE 2026-09-21 (Phase 1.5): this branch used to leave
      // `metronome` still ticking -- unreachable before HybridEngine (the
      // toggle was disabled while realtime, so 'on' + 'realtime' never
      // occurred together), but a mid-session drop to realtime can now
      // reach here with the metronome already running. Stop it explicitly;
      // the toggle's own re-render already says why.
      if (metronome) metronome.stop();
      renderMetronomeToggle();
      return;
    }
    if (!ensureMetronome()) return; // engine not up yet; ensureEngine() calls back
    retimeMetronome();
    metronome.start();
  }

  /** The multiplier cycle: off -> 1x -> 2x -> 4x -> off. */
  const METRONOME_RUNGS = [1, 2, 4];

  /**
   * The press. First time on, this fetches the section's beats (about a
   * second, cached on disk from then on); after that it is instant, and
   * every later press in the same section just steps the multiplier --
   * `subdivideBeats` (metronome.js) subdivides the SAME fit, so 2x and 4x
   * never re-fetch or re-fit either.
   *
   * Turning itself back off is deliberate in two cases -- a section with
   * no measurable pulse, and the real-time fallback engine -- because a
   * toggle that reads "on" while nothing clicks is the worst of the three
   * possible states. The status bar says which.
   */
  async function toggleMetronome() {
    if (section.full_song || metronomeState === 'fitting') return;
    if (metronomeState === 'no-cache') {
      metronomeState = 'off';
      metronomeMultiplier = 1;
      renderMetronomeToggle();
      return;
    }
    if (metronomeState === 'on') {
      const next = METRONOME_RUNGS.indexOf(metronomeMultiplier) + 1;
      if (next < METRONOME_RUNGS.length) {
        metronomeMultiplier = METRONOME_RUNGS[next];
        retimeMetronome();
        renderMetronomeToggle();
        return;
      }
      metronomeState = 'off';
      metronomeMultiplier = 1;
      if (metronome) metronome.stop();
      renderMetronomeToggle();
      return;
    }

    if (metronomeBeats === null) {
      metronomeState = 'fitting';
      renderMetronomeToggle();
      try {
        const data = await get(
          `/songs/${encodeURIComponent(payload.slug)}/sections/${encodeURIComponent(section.id)}/beats`,
        );
        metronomeBeats = Array.isArray(data.beats) ? data.beats : [];
      } catch (err) {
        console.warn(`practice.js: could not fit this section's beats (${err && err.message})`, err);
        // Left NULL, not []: a failed request (the server restarted, the
        // fit raised) must be retryable by pressing again. Only a
        // successful fit that found no pulse is a settled answer worth
        // remembering, and that one comes back as an empty list.
        metronomeState = 'none';
        renderMetronomeToggle();
        return;
      }
    }

    metronomeMultiplier = 1;
    metronomeState = metronomeBeats.length === 0 ? 'none' : 'on';
    applyMetronome();
    renderMetronomeToggle();
  }

  /**
   * Swap the loaded audio source between the mix and the isolated guitar
   * clip, on the SAME engine instance -- a hard cut (player.js's own
   * "section change" contract, R1), same mechanism screens/song.js
   * already uses to reload a different tile. No-op (just flips the flag)
   * if the engine has never been created yet -- ensureEngine() reads
   * `guitarOnly` fresh on its own first call, so there is nothing to
   * reload.
   */
  async function toggleGuitarOnly() {
    if (!demucsAvailable || guitarBusy) return;
    if (!engineReady) {
      guitarOnly = !guitarOnly;
      renderGuitarToggle();
      return;
    }

    const previous = guitarOnly;
    const wasPlaying = playing;
    guitarOnly = !guitarOnly;
    guitarBusy = true;
    // Separation (a fresh clip, first time) can take many seconds, and no
    // audio reaches the speakers for the whole `await` below -- engine.play()
    // below is the first sound once it resolves. Show it as paused for the
    // duration (caught live 2026-09-06); restored to `wasPlaying` once the
    // swap (or its revert) settles, whether or not it succeeded.
    if (wasPlaying) {
      playing = false;
      renderFootIcon();
    }
    try {
      await engine.loadSection(sectionLoadParams());
      // Same lifecycle guard as ensureEngine()'s (see `unmounted`'s own
      // declaration): the screen may have been navigated away from during
      // this await, and unmount() already destroyed `engine` -- touching it
      // further here would resurrect nodes on a closed AudioContext.
      if (unmounted) return;
      engine.setSpeedPct(speedPct);
      engine.setSemitones(shift);
      if (wasPlaying) engine.play();
    } catch (err) {
      if (unmounted) return;
      console.warn(
        `practice.js: could not switch to ${guitarOnly ? 'guitar-only' : 'mix'} `
        + `source (${err && err.message}) -- reverting`, err,
      );
      guitarOnly = previous;
      try {
        await engine.loadSection(sectionLoadParams());
        if (unmounted) return;
        engine.setSpeedPct(speedPct);
        engine.setSemitones(shift);
        if (wasPlaying) engine.play();
      } catch (revertErr) {
        if (unmounted) return;
        console.error('practice.js: could not revert source after a failed switch', revertErr);
      }
    } finally {
      if (unmounted) return;
      if (wasPlaying) {
        playing = true;
        renderFootIcon();
      }
      guitarBusy = false;
      renderGuitarToggle();
      // The source swapped under a fresh node: same beats (the isolated
      // clip is cut from the same recording, so source seconds are source
      // seconds), new node, so the click has to be re-anchored.
      retimeMetronome();
      renderDiscrete();
    }
  }

  function loopDurationPlayback() {
    return (section.end_s - section.start_s) / (audibleSpeedPct() / 100);
  }

  // Where the audible output is, in SOURCE seconds (module doc, decision 3).
  // Before any engine has answered, the top of what will play.
  function sourcePos() {
    const s = engineReady ? engine.sourcePosition() : null;
    return s ?? (section.start_s - preRollSourceSeconds());
  }

  // ---- #3: the GX-100 patch-change timeline, resolved against wherever
  // the loop actually is right now ----
  // Used to be sent ONCE, at mount, resolved at the section's own
  // start_s -- fine for a short drilled section (one patch, start to
  // end, by construction), wrong for `full_song` ("whole song"), which
  // covers the entire recording and can legitimately cross several
  // `patch_changes` entries as it loops (found live 2026-09-26,
  // for-my-grana/whole-song: five entries across the song, and only the
  // first one ever reached the pedal). `activePatchMemory` mirrors
  // song.js's own applyPatchAt -- resolved every tick, sent only on an
  // actual change, so a section that never crosses a boundary still
  // sends exactly once, at mount, same as before.
  let activePatchMemory = null;
  function applyPatchAt(atS) {
    const memory = resolvePatchAt(payload.patch_changes, atS);
    if (memory === activePatchMemory) return;
    activePatchMemory = memory;
    sendProgramChange(memory);
  }

  root.innerHTML = `
    <div data-main class="p-main">
      <div class="p-bar">
        <a class="p-bar-back" href="#/song/${encodeURIComponent(payload.slug)}" aria-label="Back to the song" title="Back to the song">&#8249;</a>
        <button type="button" class="p-bar-title" data-pick aria-label="Choose a section or song">
          <span class="p-bar-name">${escapeHtml(section.name)} <i>&#9662;</i></span>
          <span class="p-bar-sub">${escapeHtml(payload.title)} &middot; <b data-bar-state></b></span>
        </button>
        <button type="button" class="p-help-btn mono" data-help-btn aria-label="Keyboard and pedal shortcuts"
                >? Shortcuts</button>
        <button type="button" class="p-bar-more" data-settings aria-label="Section settings" title="Section settings">${GEAR_ICON}</button>
      </div>
      <div class="p-meta">
        <div class="p-meta-main">
          <div class="p-links">
            ${payload.setlist ? `<a class="p-setlist-link" href="#/" title="Back to ${escapeHtml(payload.setlist.name)}"
               >${escapeHtml(payload.setlist.name)}</a><span class="p-dot">&middot;</span>` : ''}
            <a class="p-song-link" href="#/song/${encodeURIComponent(payload.slug)}">${escapeHtml(songLinkLabel(payload.title, payload.artist))}</a>
          </div>
          <div class="mono p-crumb" data-breadcrumb></div>
        </div>
        <div class="p-ctl-col">
          <div class="p-ctl-row">
            <div class="p-ctl" data-metronome-control>
              <div class="lbl p-ctl-lbl">Metronome</div>
              <div class="p-ctl-box">
                <button class="stepper-btn p-toggle" data-metronome-toggle aria-pressed="false" title="Metronome (m)"
                        >${METRONOME_ICON}<span data-metronome-label class="mono p-toggle-label"></span></button>
              </div>
            </div>
            <div class="p-ctl">
              <div class="lbl p-ctl-lbl">Auto speed-up</div>
              <div class="p-ctl-box">
                <button class="stepper-btn p-toggle" data-auto-advance-toggle aria-pressed="true" title="Auto speed-up (a)"
                        ><span data-auto-advance-label class="mono p-toggle-label"></span></button>
              </div>
            </div>
            <div class="p-ctl" style="display:${demucsAvailable ? 'flex' : 'none'}">
              <div class="lbl p-ctl-lbl">Instrument only</div>
              <div class="p-ctl-box p-ctl-box--good">
                <button class="stepper-btn p-toggle" data-guitar-toggle aria-pressed="false"></button>
              </div>
            </div>
          </div>
          <div class="mono p-tuning" data-tuning-caption></div>
        </div>
      </div>

      <div class="p-hero">
        <div class="p-stat p-stat--speed">
          <div class="lbl">Speed</div>
          <div data-speed-cell></div>
          <div class="mono p-stat-sub" data-speed-sub></div>
        </div>
        <div class="p-stat p-stat--reps">
          <div class="lbl">Reps</div>
          <div class="num p-big" data-reps-val></div>
          <div class="mono p-stat-sub" data-reps-sub></div>
        </div>
        <div class="p-ring">
          <svg width="300" height="300" viewBox="0 0 300 300" aria-label="Loop progress">
            <circle cx="150" cy="150" r="${RING_R}" fill="none" stroke="var(--hairline,#1C2523)" stroke-width="9"></circle>
            <circle data-ring-arc cx="150" cy="150" r="${RING_R}" fill="none" stroke="var(--accent,#E0913F)" stroke-width="9"
                    stroke-linecap="round" stroke-dasharray="${RING_CIRC}" transform="rotate(-90 150 150)"></circle>
            <text x="150" y="143" text-anchor="middle" fill="var(--ink-3,#6A7873)"
                  font-family="'IBM Plex Mono',monospace" font-size="15" letter-spacing="3.5">LOOP</text>
            <text data-ring-pct x="150" y="186" text-anchor="middle" fill="var(--ink,#E8EEEB)"
                  font-family="Archivo,sans-serif" font-size="46" font-weight="600"></text>
          </svg>
        </div>
      </div>

      <div data-next-rung class="p-next"></div>

      <div class="p-wave-box">
        <div class="p-caps">
          <div class="mono p-cap" data-cap-start></div>
          <div class="mono p-cap" data-cap-mid></div>
          <div class="mono p-cap" data-cap-end></div>
        </div>
        <div data-wave-host class="p-wave">
          <canvas data-grid-canvas></canvas>
          <svg data-wave-svg preserveAspectRatio="none"></svg>
          <div class="p-playhead" data-playhead></div>
          <div class="p-playhead-cap" data-playhead-cap></div>
        </div>
        <div data-patch-lane></div>
      </div>

      <div data-foot class="p-foot"></div>
      <div class="mono p-midi" data-midi-status></div>
      <div class="p-notice" data-device-notice role="status" style="display:none"></div>
    </div>

    <div class="status-bar" data-status-bar>
      <div class="mono status-text" data-status-text></div>
      <div class="render-track" data-status-track style="display:none"><div class="render-bar"></div></div>
    </div>

    <div class="p-help" data-help-overlay>
      <div class="p-help-box" role="dialog" aria-label="Shortcuts">
        <div class="p-help-head">
          <div class="p-help-title">Shortcuts</div>
          <div class="mono lbl p-help-close">? to close</div>
        </div>
        <div class="p-help-body" data-help-body></div>
      </div>
    </div>
  `;

  const barStateEl = root.querySelector('[data-bar-state]');
  const breadcrumbEl = root.querySelector('[data-breadcrumb]');
  const tuningCaptionEl = root.querySelector('[data-tuning-caption]');
  const guitarToggleEl = root.querySelector('[data-guitar-toggle]');
  const metronomeToggleEl = root.querySelector('[data-metronome-toggle]');
  const speedCellEl = root.querySelector('[data-speed-cell]');
  const speedSubEl = root.querySelector('[data-speed-sub]');
  const repsValEl = root.querySelector('[data-reps-val]');
  const repsSubEl = root.querySelector('[data-reps-sub]');
  const ringArcEl = root.querySelector('[data-ring-arc]');
  const ringPctEl = root.querySelector('[data-ring-pct]');
  const nextRungEl = root.querySelector('[data-next-rung]');
  const capStartEl = root.querySelector('[data-cap-start]');
  const capMidEl = root.querySelector('[data-cap-mid]');
  const capEndEl = root.querySelector('[data-cap-end]');
  const waveHost = root.querySelector('[data-wave-host]');
  const waveSvg = root.querySelector('[data-wave-svg]');
  const gridCanvas = root.querySelector('[data-grid-canvas]');
  const playheadEl = root.querySelector('[data-playhead]');
  const playheadCapEl = root.querySelector('[data-playhead-cap]');
  const patchLaneEl = root.querySelector('[data-patch-lane]');
  // Names for the dots' tooltips: asked of the device once, and again only if that failed.
  let patchNames = new Map();
  let patchNamesAsked = false;
  let patchView = null;
  const footEl = root.querySelector('[data-foot]');
  const midiStatusEl = root.querySelector('[data-midi-status]');
  const statusBarEl = root.querySelector('[data-status-bar]');
  const statusTextEl = root.querySelector('[data-status-text]');
  const statusTrackEl = root.querySelector('[data-status-track]');
  const helpOverlay = root.querySelector('[data-help-overlay]');
  const helpBodyEl = root.querySelector('[data-help-body]');

  // Reverse KEY_MAP once: action name -> every key that reaches it (usually
  // one, but the table doesn't promise that). Built from KEY_MAP/ACTIONS
  // directly so this can never drift from what actually fires -- no second
  // hand-typed shortcut list to fall out of sync with keys.js/actions.js.
  const keysForAction = {};
  for (const [key, name] of Object.entries(KEY_MAP)) {
    (keysForAction[name] ??= []).push(key);
  }
  function renderHelp() {
    helpBodyEl.innerHTML = Object.entries(ACTIONS).map(([name, spec]) => {
      const keys = (keysForAction[name] ?? []).map(keyLabel).join(' / ');
      const cc = spec.cc != null ? `CC ${spec.cc}` : '';
      return `
        <div class="p-help-row">
          <div class="p-help-name">${escapeHtml(spec.label ?? name)}</div>
          <div class="mono p-help-keys">${escapeHtml([keys, cc].filter(Boolean).join('  ·  ') || '—')}</div>
        </div>`;
    }).join('');
  }
  function toggleHelp() {
    const opening = helpOverlay.style.display !== 'flex';
    if (opening) renderHelp();
    helpOverlay.style.display = opening ? 'flex' : 'none';
  }
  helpOverlay.addEventListener('click', (e) => { if (e.target === helpOverlay) toggleHelp(); });

  // ---- the bar: the title opens a Sections / Songs picker, the gear opens the settings ----
  // On every width (docs/11 D; they used to exist on a phone only). Sections are
  // the ones already in the payload; the setlist's songs are fetched on first use. Choosing one
  // just changes the hash, exactly like prev/next_section does. The settings sheet MOVES the
  // header's own control cluster (metronome, instrument-only, transpose) into itself and back on
  // close, so there is one set of buttons with one set of listeners, never a duplicate.
  const sheetHost = document.createElement('div');
  stage.appendChild(sheetHost);
  let sheetOnClose = null;
  function closeSheet() {
    sheetHost.innerHTML = '';
    if (sheetOnClose) { const f = sheetOnClose; sheetOnClose = null; f(); }
  }
  function openSheet(headHtml, bodyHtml, { onClose, adopt } = {}) {
    closeSheet();
    sheetHost.innerHTML = `
      <div class="p-sheet-back" data-sheet-back>
        <div class="p-sheet" role="dialog">
          <div class="p-sheet-head">${headHtml}<button type="button" class="p-navbtn" data-sheet-close>Done</button></div>
          <div class="p-sheet-body" data-sheet-body>${bodyHtml}</div>
        </div>
      </div>`;
    sheetOnClose = onClose ?? null;
    const body = sheetHost.querySelector('[data-sheet-body]');
    if (adopt) body.appendChild(adopt);
    sheetHost.querySelector('[data-sheet-back]').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSheet(); });
    sheetHost.querySelector('[data-sheet-close]').addEventListener('click', closeSheet);
    return body;
  }
  let setlistSongs = null;
  async function loadSetlistSongs() {
    if (setlistSongs) return setlistSongs;
    const id = currentSetlist();
    if (!id) return [];
    try {
      const dash = await get(`/setlists/${encodeURIComponent(id)}/dashboard`);
      setlistSongs = (dash.rows ?? []).filter((r) => !r.needs_audio || r.readiness !== null);
    } catch { setlistSongs = []; }
    return setlistSongs;
  }
  const sectionRowsHtml = () => orderSections(payload.sections).map((s) => `
      <button type="button" class="p-row${s.id === section.id ? ' p-row--on' : ''}"
              data-go="#/practice/${encodeURIComponent(payload.slug)}/${encodeURIComponent(s.id)}" style="padding-left:${14 + 14 * (s.ancestors ? s.ancestors.length : 0)}px">
        <span>${escapeHtml(s.name)}</span>
        <span class="mono">${escapeHtml(barBeatLabel(s.start_s, payload.tempo))}&ndash;${escapeHtml(barBeatLabel(s.end_s, payload.tempo))}</span>
      </button>`).join('');
  const songRowsHtml = (songs) => songs.length ? songs.map((r) => `
      <button type="button" class="p-row${r.slug === payload.slug ? ' p-row--on' : ''}" data-go="#/song/${encodeURIComponent(r.slug)}">
        <span>${escapeHtml(r.title)}<br><small>${escapeHtml(r.artist ?? '')}</small></span>
        <span class="mono">${r.readiness == null ? '' : Math.round(r.readiness * 100) + '%'}</span>
      </button>`).join('') : '<div class="p-empty">No setlist open.</div>';
  async function openPicker(tab = 'sections') {
    const songs = tab === 'songs' ? await loadSetlistSongs() : [];
    const tabs = `<div class="p-tabs">
      <button type="button" class="p-tab${tab === 'sections' ? ' on' : ''}" data-tab="sections">Sections</button>
      <button type="button" class="p-tab${tab === 'songs' ? ' on' : ''}" data-tab="songs">Songs</button></div>`;
    const body = openSheet(tabs, tab === 'sections' ? sectionRowsHtml() : songRowsHtml(songs));
    sheetHost.querySelectorAll('[data-tab]').forEach((t) => t.addEventListener('click', () => openPicker(t.dataset.tab)));
    body.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => { closeSheet(); go(b.dataset.go); }));
  }
  root.querySelector('[data-pick]').addEventListener('click', () => openPicker('sections'));
  const ctlCol = root.querySelector('.p-ctl-col');
  const ctlHome = ctlCol.parentNode;
  root.querySelector('[data-settings]').addEventListener('click', openSettings);

  // ---- the gear: ONE sheet for everything about this section (Paolo, 2026-12-22) ----
  // Playback (metronome, instrument only: the header's own controls, moved in and back
  // so there is one set of buttons) and the section itself (name, start/end with its exact
  // seconds and snap, the practice ladder, Delete in red). It used to be two places -- this
  // sheet, and an Edit button back on the song page's list -- and a riff that kept resuming at
  // 50% needed its ladder Start raised without leaving the loop.
  //
  // The section form is song-mobile.js's, not a copy, and writes through the song page's one PUT.
  // A rename applies in place; anything that changes how the section plays (its span, its snap,
  // its ladder) re-reads the screen once the sheet closes, because the speed it resumes at is the
  // server's answer (songs.py `_resume`, from the ledger and the ladder), never recomputed here.
  const overlays = createOverlays(); // the start/end wizard's overlay slot
  let editing = { ...section };
  let playbackEdited = false;
  async function saveSection(partial) {
    const current = editing;
    const body = {
      name: current.name, start_s: current.start_s, end_s: current.end_s, snapped: current.snapped,
      target_speed: current.target_speed, start_speed: current.start_speed,
      ladder_step: current.ladder_step, reps_to_advance: current.reps_to_advance,
      notes: current.notes, counts_toward_readiness: current.counts_toward_readiness,
      // A full replace server-side: full_song must be echoed or the first edit strips it.
      lead_in_beats: current.lead_in_beats, full_song: current.full_song,
      ...partial,
    };
    const res = await put(`/songs/${encodeURIComponent(payload.slug)}/sections/${encodeURIComponent(section.id)}`, body);
    editing = { ...editing, ...(res.sections.find((s) => s.id === section.id) ?? body) };
    if (editChangesPlayback(partial)) playbackEdited = true;
    if ('name' in partial) {
      section.name = editing.name;
      const nameEl = root.querySelector('.p-bar-name');
      if (nameEl) nameEl.innerHTML = `${escapeHtml(section.name)} <i>&#9662;</i>`;
    }
  }
  function afterEdit() {
    if (unmounted) return;
    if (playbackEdited) route();
  }
  function openSettings() {
    editing = { ...section };
    playbackEdited = false;
    let handedToWizard = false;
    // Whichever way the sheet closes (Done, a tap outside), the header's controls go home and what
    // was saved is applied -- unless "Change start / end" took over, which applies on ITS close.
    const body = openSheet('<div class="lbl p-ctl-lbl">Settings</div>', `
      <div class="lbl p-sheet-lbl">Playback</div>
      <div data-ctl-slot></div>
      <div class="p-sheet-form" data-section-form>${editFormHtml(editing, {
        sections: payload.sections, practice: payload.practice, tempo: payload.tempo,
        mode: 'inline', practiceButton: false,
      })}</div>
      <button type="button" class="p-row" data-sheet-help><span>Keyboard and pedal shortcuts</span><span class="mono">?</span></button>`, {
      onClose: () => { ctlHome.appendChild(ctlCol); if (!handedToWizard) afterEdit(); },
    });
    body.querySelector('[data-ctl-slot]').appendChild(ctlCol);
    // The shortcuts list on every width (a phone has no "? Shortcuts" button, but may have a
    // pedal): the same 'help' action the ? key, the bar button and a pedal reach.
    body.querySelector('[data-sheet-help]').addEventListener('click', () => { closeSheet(); dispatch('help', 'ui'); });
    wireEditForm(body.querySelector('[data-section-form]'), {
      save: saveSection,
      // "Go back to": one mark in my ledger, then the screen re-reads where it resumes (on close).
      goBack: async (speed) => {
        const what = { speed, song: payload.slug, section: section.id, setlist: payload.setlist ? payload.setlist.id : undefined };
        if (await goBack(what, { ask: confirmDialog, post, newId: newRepId })) {
          playbackEdited = true;
          closeSheet();
        }
      },
      remove: async () => {
        if (!(await confirmDialog({ title: 'Delete this section', body: `Delete "${editing.name}"? This cannot be undone.`, confirmLabel: 'Delete section' }))) return;
        await del(`/songs/${encodeURIComponent(payload.slug)}/sections/${encodeURIComponent(section.id)}`);
        playbackEdited = false;
        closeSheet();
        go(`#/song/${encodeURIComponent(payload.slug)}`);
      },
      changeRange: () => {
        // One engine at a time: the wizard has its own Listen.
        if (playing) dispatch('play_pause', 'ui');
        handedToWizard = true;
        closeSheet();
        // The wizard holds the one overlay slot itself; wrap its closer so what it (or the sheet
        // before it) saved is applied when it goes, by Cancel, Save or Escape alike.
        const wizardOverlays = { ...overlays, hold: (close) => overlays.hold(() => { close(); afterEdit(); }) };
        openWizard({
          payload, slug: payload.slug, durationS, grid, overlays: wizardOverlays,
          sections: () => payload.sections,
          peaks: () => peaks,
          shift: () => shift,
          save: ({ name, start_s, end_s, snapped }) => saveSection({ name, start_s, end_s, snapped }),
        }, editing);
      },
      practice: closeSheet,
      close: closeSheet,
    });
  }

  // A phone in a kitchen: keep the screen on while the loop runs (Wake Lock, where it exists).
  let wakeLock = null;
  async function holdScreen() {
    if (!isCompact() || !navigator.wakeLock || document.visibilityState !== 'visible' || unmounted) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* denied / unsupported */ }
  }
  document.addEventListener('visibilitychange', holdScreen);
  holdScreen();

  // ---- foot strip: every ACTIONS entry with `chip: true`, in ACTIONS' own
  // table order (never hand-reordered — see CLAUDE.md's "one action table").
  // Six of these also carry a pedal CC (design/Main.dc.html's fixed
  // vocabulary, docs/05-foot-control.md's "resist a seventh" — that rule is
  // about the PEDAL, not this on-screen strip); restart_section, added live
  // 2026-09-10 at Paolo's request, is mouse/keyboard only, so its
  // chip__head corner shows its keyboard shortcut instead of a CC number.
  // Group Q, Q1's original layout (icon right-aligned, label+CC stacked
  // left) was replaced 2026-09-06 at Paolo's request: label top-left,
  // CC/key top-right (chip__head), icon large (88px, 4x FOOT_ICONS' own
  // 22px viewBox) and centred in the remaining chip body below the header. ----
  const footActions = Object.entries(ACTIONS).filter(([, spec]) => spec.chip);
  // The pedal's CC number is the foot LEGEND: it is drawn only when a device (an agent, or Web
  // MIDI) is present (docs/09 6.6) -- otherwise the corner shows the keyboard key instead, and
  // never a CC for hardware nobody has. Re-evaluated when the device picture changes.
  function cornerLabel(name, spec) {
    const keys = (keysForAction[name] ?? []).map(keyLabel).join(' / ');
    return spec.cc != null && deviceGates().footLegend ? `CC ${spec.cc}` : keys;
  }
  footEl.innerHTML = footActions.map(([name, spec]) => {
    const corner = cornerLabel(name, spec);
    return `
    <button type="button" class="chip" data-chip="${name}">
      <div class="chip__head">
        <div class="chip__label">${escapeHtml(spec.label)}</div>
        <div class="mono chip__corner" data-chip-corner="${name}">${escapeHtml(corner)}</div>
      </div>
      <div class="chip__icon" data-chip-icon="${name}">${FOOT_ICONS[name] ?? ''}</div>
    </button>`;
  }).join('');
  footEl.querySelectorAll('[data-chip]').forEach((btn) => {
    btn.addEventListener('click', () => dispatch(btn.dataset.chip, 'ui'));
  });
  const playChipIconEl = footEl.querySelector('[data-chip-icon="play_pause"]');
  /** Swaps the play_pause chip's icon on the engine's ACTUAL playing state
   *  (never a static play glyph, per FOOT_ICONS' own doc) — called once at
   *  mount to set the initial paused icon, and again every time `playing`
   *  actually changes (play_pause's own handler, below). Cheap enough to
   *  call from a discrete event; never called per-frame. */
  function renderFootIcon() {
    if (playChipIconEl) playChipIconEl.innerHTML = playing ? PAUSE_ICON : PLAY_ICON;
  }
  renderFootIcon();

  // ---- L2: a quiet foot-pedal connection indicator, driven by midi.js's
  // own state (this process cannot enumerate a pedal itself -- see
  // doctor.py's identical "matched in the browser, never from here"). No
  // settings screen exists for "Chrome/Edge only" to live on (there is no
  // settings artboard), so the browser note sits here too, at the one
  // place a disconnected pedal is actually noticed. ----
  let webMidiConnected = false;
  function renderMidiStatus(connected) {
    if (typeof connected === 'boolean') webMidiConnected = connected;
    if (!midiStatusEl) return;
    // Hidden, not disabled, when there is no device at all (docs/09 6.6). Through the agent the
    // foot controller is not a Web MIDI port, so its state comes from the agent's own report.
    const caps = deviceCapabilities();
    midiStatusEl.style.display = deviceGates().footLegend ? '' : 'none';
    midiStatusEl.textContent = caps.footswitch
      ? `Foot pedal connected through ${caps.bridge ? 'the GX-100 Bridge' : 'your agent'}`
      : webMidiConnected
        ? 'Foot pedal connected'
        : 'No foot pedal detected';
    footEl.querySelectorAll('[data-chip-corner]').forEach((node) => {
      node.textContent = cornerLabel(node.dataset.chipCorner, ACTIONS[node.dataset.chipCorner]);
    });
    if (patchLaneEl) patchLaneEl.style.display = deviceGates().patchLane ? '' : 'none';
  }
  const unsubMidi = onConnectionChange(renderMidiStatus);
  // Program Change refusals (a key missing) in plain words, in the one place a person is looking.
  const noticeEl = root.querySelector('[data-device-notice]');
  const unsubDevices = onDevicesChange(() => {
    renderMidiStatus();
    loadPatchNames(); // the device may only just have arrived
    // The device picture changed (a switch was flipped, an agent came or went): an old refusal
    // may no longer be true. The next one is announced afresh.
    if (noticeEl) noticeEl.style.display = 'none';
  });
  const unsubNotice = onDeviceNotice(({ message }) => {
    if (!noticeEl) return;
    noticeEl.textContent = message;
    noticeEl.style.display = '';
  });
  // This screen wants the pedal: the server relays raw input to the tab that claimed it last.
  const releaseInput = claimInput();

  // No transpose stepper here (2026-12-22): transpose is the song's, one value for every section,
  // so it is set on the song page; the caption under these controls still says what it is, and
  // the -/= keys and a pedal still reach it.
  // ---- help button ----
  // The visible way into the shortcuts list (docs/11 A): the same 'help' action the ? key and
  // a pedal reach, never a private toggle. Wide screens only -- css/practice.css hides it on a
  // phone, where there is no keyboard; the gear's settings sheet lists the shortcuts there instead.
  root.querySelector('[data-help-btn]').addEventListener('click', () => dispatch('help', 'ui'));

  // ---- "Guitar only" toggle (Phase 1.5, S3) ----
  if (guitarToggleEl) guitarToggleEl.addEventListener('click', toggleGuitarOnly);
  renderGuitarToggle();

  // ---- metronome toggle (2026-09-12) ----
  // The button dispatches the ACTION rather than calling the handler --
  // CLAUDE.md's "one action table shared by mouse, keyboard and MIDI": the
  // 'm' key and this button must reach the same code by the same route,
  // and a screen's own button is not a private shortcut around the table.
  if (metronomeToggleEl) {
    metronomeToggleEl.addEventListener('click', () => dispatch('metronome_toggle', 'ui'));
  }
  renderMetronomeToggle();

  const autoAdvanceToggleEl = root.querySelector('[data-auto-advance-toggle]');
  function renderAutoAdvanceToggle() {
    autoAdvanceToggleEl.setAttribute('aria-pressed', String(ladder.autoAdvance));
    autoAdvanceToggleEl.style.color = ladder.autoAdvance ? 'var(--accent,#E0913F)' : '';
    autoAdvanceToggleEl.querySelector('[data-auto-advance-label]').textContent = ladder.autoAdvance ? 'On' : 'Off';
  }
  /** Flip it for this session at once; save it for every section and device in the background. */
  function toggleAutoAdvance() {
    ladder.autoAdvance = !ladder.autoAdvance;
    renderAutoAdvanceToggle();
    renderDiscrete();
    saveAutoAdvance(ladder.autoAdvance).catch((err) => console.error('practice.js: saving Auto speed-up failed', err));
  }
  autoAdvanceToggleEl.addEventListener('click', () => dispatch('auto_advance_toggle', 'ui'));
  renderAutoAdvanceToggle();

  function tuningNote() {
    return tuningCaption(knownRecordingTuning(payload.recording), shift);
  }

  // ---- one canonical playback-progress fraction, per the design system's
  // "everything is driven by one 0-1 fraction" rule. See module doc,
  // decision 3, for why this is a local wall-clock estimate rather than
  // read from the engine. ----
  function currentP() {
    return progressAt(sourcePos(), section).p;
  }

  const durationS = payload.recording.duration_s;
  // See song.js's decision 4 -- same computeGrid, same degrade to {bars:[],
  // beats:[]} with no tempo. Positions are whole-song source seconds; the
  // windowed `view()` below (and drawGrid's own skip-outside-view rule)
  // clips to whatever the section's own span shows, same as song.js's
  // whole-song view clips to the canvas width.
  const grid = computeGrid(payload.tempo, durationS);
  function view() {
    return { startS: section.start_s, endS: section.end_s, widthPx: waveHost.clientWidth || 1 };
  }

  function renderWave() {
    const v = view();
    if (gridCanvas.clientWidth) {
      const { ctx } = sizeCanvas(gridCanvas);
      ctx.clearRect(0, 0, gridCanvas.clientWidth, gridCanvas.clientHeight);
      drawGrid(ctx, v, grid);
    }
    const windowed = slicePeaksToWindow(peaks, section.start_s, section.end_s, durationS);
    // Cosmetic only -- see wave.js's own `loudnessGainDb` doc. peaks.json
    // itself stays the real, unaltered amplitude on disk.
    drawWave(waveSvg, windowed, v, currentP(), { ...PRACTICE_WAVE_OPTS, loudnessGainDb: payload.loudness_gain_db });
    renderPatchLane(v);
  }

  // Read-only mirror of song.js's own patch-change dots (renderPatchLane
  // there) -- editing a patch stays a song.js job (CLAUDE.md's "one action
  // table" is about controls, not about every screen owning every edit),
  // this screen only needs to show which memory the section is currently
  // scheduled to cross, and where.
  async function loadPatchNames() {
    if (patchNamesAsked || !deviceGates().patchLane || !payload.patch_changes?.length) return;
    patchNamesAsked = true;
    const out = await listPatches();
    if (unmounted) return;
    if (!out.ok) { patchNamesAsked = false; return; }
    patchNames = new Map(out.patches.map((x) => [x.id, x.name]));
    if (patchView) renderPatchLane(patchView);
  }

  function renderPatchLane(v) {
    if (!patchLaneEl) return;
    patchView = v;
    loadPatchNames();
    const dots = (payload.patch_changes || []).map((c) => {
      const x = viewX(c.at_s, v);
      if (x < -6 || x > v.widthPx + 6) return '';
      return `<div title="${escapeHtml(patchTitle(c, patchNames))}" style="position:absolute;left:${x}px;top:2px;
        width:10px;height:10px;border-radius:50%;background:var(--accent,#E0913F);transform:translateX(-50%)"></div>`;
    }).join('');
    patchLaneEl.innerHTML = dots;
  }

  /** Cheap, every-frame updates: ring, playhead. No DOM rebuild — direct
   *  attribute/style writes only. */
  function renderCheap() {
    const p = currentP();
    ringArcEl.setAttribute('stroke-dashoffset', String(RING_CIRC * (1 - p)));
    ringPctEl.textContent = `${Math.round(p * 100)}%`;
    playheadEl.style.left = `${p * 100}%`;
    playheadCapEl.style.left = `${p * 100}%`;

    // Per-frame, not in renderDiscrete: it flips the instant the lead-in
    // ends. #5 removed the count-in overlay, not the lead-in audio itself.
    const { leadIn } = progressAt(sourcePos(), section);
    // The bar's state word, on every width (it was also a separate eyebrow over the old
    // desktop title, which said the same thing twice).
    const state = advancing ? 'Faster now' : (leadIn ? 'Lead-in' : 'Practising');
    if (barStateEl.textContent !== state) barStateEl.textContent = state;
    barStateEl.classList.toggle('p-state--good', advancing);
  }

  /** Everything that changes only on a discrete event (speed/shift/rep/
   *  phase change) — full innerHTML rebuild of the small handful of
   *  elements that carry it, cheap because it never runs per-frame. */
  function renderDiscrete() {
    const ancestorNote = section.ancestors && section.ancestors.length
      ? `INSIDE ${escapeHtml(payload.sections.find((s) => s.id === section.ancestors[section.ancestors.length - 1])?.name ?? '').toUpperCase()} · `
      : '';
    breadcrumbEl.textContent = `${ancestorNote}BARS ${barBeatLabel(section.start_s, payload.tempo)}–${barBeatLabel(section.end_s, payload.tempo)}`;

    tuningCaptionEl.textContent = tuningNote();

    // The big number is the TARGET -- what was pressed -- and it is drawn
    // hollow until the room is actually making it, with the audible rung
    // named underneath. Paolo's own call, 2026-09-11: "it is highly
    // irritating that I cannot trust what is displayed". Showing only the
    // target (what it did before) lies for as long as a render takes;
    // showing only the audible rung makes a press look ignored. Showing
    // both, with the pending one visibly unfinished, is the only version
    // where every pixel is true.
    const audiblePct = audibleSpeedPct();
    const speedPending = audiblePct !== speedPct;
    const currentBpm = Math.round(payload.tempo.bpm * (audiblePct / 100));
    speedSubEl.textContent = speedPending
      ? `playing ${audiblePct}% · ${currentBpm} bpm`
      : (isCompact() ? `${currentBpm} bpm` : `${currentBpm} bpm · ${payload.tempo.bpm.toFixed(1)} at full speed`);
    // Sizes live in css/practice.css (clamp()ed on a wide screen); only the state is a class here.
    const speedNumClass = speedPending ? 'num p-big p-big--pending' : 'num p-big';

    if (advancing && advanceInfo) {
      speedCellEl.innerHTML = `
        <div class="p-adv">
          <div class="mono num p-adv-old">${advanceInfo.oldSpeed}%</div>
          <div class="mono p-adv-delta">+${(advanceInfo.newSpeed - advanceInfo.oldSpeed).toFixed(advanceInfo.newSpeed % 1 === 0 && advanceInfo.oldSpeed % 1 === 0 ? 0 : 1)}</div>
        </div>
        <div class="${speedPending ? speedNumClass : 'num p-big p-big--glow'}">${speedPct}%</div>`;
      repsValEl.textContent = '0';
      repsValEl.style.color = 'var(--recessive,#4C635C)';
      repsSubEl.textContent = 'count starts again at the new speed';
    } else {
      speedCellEl.innerHTML = `<div class="${speedNumClass}">${speedPct}%</div>`;
      repsValEl.textContent = String(repCount);
      repsValEl.style.color = 'var(--ink,#E8EEEB)';
      const remaining = ladder.remaining;
      repsSubEl.textContent = rungHint(speedPct, cfg) == null
        ? (isCompact() ? 'at target' : 'at target speed')
        : ladder.ready
          ? `${ladder.cleanAtSpeed} of ${cfg.repsToAdvance} clean · ready`
          : (isCompact() ? `${ladder.cleanAtSpeed} / ${cfg.repsToAdvance} clean` : `${ladder.cleanAtSpeed} of ${cfg.repsToAdvance} clean to advance`);
    }

    const nxt = rungHint(speedPct, cfg);
    if (advancing && advanceInfo) {
      const t = advanceInfo.earnedAt;
      const hh = String(t.getHours()).padStart(2, '0');
      const mm = String(t.getMinutes()).padStart(2, '0');
      nextRungEl.innerHTML = `
        <div class="p-next-rule p-next-rule--good"></div>
        <div class="p-next-text">${cfg.repsToAdvance} clean rep${cfg.repsToAdvance === 1 ? '' : 's'} at
          <span class="mono p-strong">${advanceInfo.oldSpeed}%</span> &middot; earned at ${hh}:${mm}
          ${nxt != null ? `&middot; <span>next</span> <span class="p-accent">${nxt}%</span>` : ''}
        </div>`;
    } else {
      const text = nextSpeedHtml({
        next: nxt, remaining: ladder.remaining, auto: ladder.autoAdvance, ready: ladder.ready, compact: isCompact(),
      });
      // No whitespace inside .p-next-text when it is empty: css/practice.css hides the line
      // with :empty on a phone, where "at target" is already said under the reps.
      nextRungEl.innerHTML = `<div class="p-next-rule"></div><div class="p-next-text">${text}</div>`;
    }

    const loopS = loopDurationPlayback();
    const barsInSection = Math.max(1, Math.round((section.end_s - section.start_s) / (secPerBeat(payload.tempo) * beatsPerBar(payload.tempo))));
    const preRollBeats = Math.round(payload.practice.pre_roll_beats);
    capStartEl.textContent = `BAR ${barBeatLabel(section.start_s, payload.tempo)}`;
    // `loopS` is the AUDIBLE lap length, so the percent beside it has to be
    // the audible rung too -- naming the pressed one there would put two
    // numbers that disagree in the same sentence.
    capMidEl.textContent = `${preRollBeats} BEAT${preRollBeats === 1 ? '' : 'S'} LEAD-IN · ${barsInSection} BARS · ${loopS.toFixed(1)} s AT ${audiblePct}%`;
    capEndEl.textContent = `BAR ${barBeatLabel(section.end_s, payload.tempo)}`;
  }

  function renderAll() {
    renderDiscrete();
    renderCheap();
    renderWave();
  }

  // ---- Phase 1.5, P2: waveform click-to-seek ----
  // Click position -> fraction of the visible window (view(), the SAME
  // view math the ring/playhead already use) -> source seconds ->
  // engine.seek() (P1), redrawn at once rather than on the next frame. Never itself
  // counts a rep -- seekToClientX below touches neither `repCount` nor
  // `/api/rep` (asserted directly, as a lint-style check against its own
  // source -- see web/tests/test_practice_seek.mjs), and engine.seek()
  // (P1's own contract) disqualifies whatever lap is in flight rather
  // than producing one.
  waveHost.addEventListener('pointerdown', (e) => seekToClientX(e.clientX));
  function seekToClientX(clientX) {
    if (progressAt(sourcePos(), section).leadIn) return; // not during the lead-in
    const rect = waveHost.getBoundingClientRect();
    const { sourceS } = computeSeekPosition(clientX, rect, view());
    if (engineReady) {
      try { engine.seek(sourceS); } catch { /* no node yet -- nothing to seek */ }
    }
    if (metronome) metronome.resync();
    renderCheap();
  }

  // ---- the engine (this unit's half of D7) ----
  // The three bindings themselves live near the top of mount() -- see the
  // note there; only the functions that use them belong here.
  /**
   * Create the RealtimeEngine and load this section -- but only once, and
   * only ever called from inside a user-gesture handler (play_pause,
   * below), never from mount() itself.
   *
   * FOUND LIVE 2026-09-06: this used to run in a floating async IIFE at
   * mount time. Browsers suspend a freshly-created AudioContext until it
   * is resumed from within a user gesture's call stack; loadSection()
   * awaits ctx.resume(), so calling it eagerly on mount left the context
   * permanently suspended -- no audio ever played and the worklet's
   * process() callback never ran, so 'pass' never fired. Meanwhile
   * tick()'s local wall-clock estimate (module doc, decision 3) kept
   * advancing regardless of any of that and made the ring/waveform/
   * playhead visually complete a lap with nothing behind it -- "it did
   * one rep but the counter still shows 0", because repCount only moves
   * on a genuine 'pass' from the engine, never from the local estimate.
   * @returns {Promise<void>}
   */
  async function startEngine(kind) {
    const e = createEngine(undefined, { kind });
    e.addEventListener('pass', onPass);
    // Only BufferEngine fires this; RealtimeEngine has nothing to wait for.
    e.addEventListener('rendering', (event) => {
      renderStage = event.detail.stage;
      renderSpeedPct = event.detail.speedPct;
      renderSemitones = event.detail.semitones;
      // A new attempt starting supersedes whatever the last one's failure
      // said -- the same "say so once" spirit as the render/error split
      // below: a stale complaint about the press before this one is never
      // more relevant than the press actually in flight now.
      if (event.detail.stage) engineError = null;
      renderGuitarToggle();
      renderStatusBar();
    });
    e.addEventListener('rung', (event) => onRung(event.detail));
    // Phase 1.5: HybridEngine's own signal for "which engine is audible
    // right now" -- fired at first load (cache hit/miss decided) and again
    // at every hard-cut swap in either direction (a mid-session press
    // landing on an uncached combo, or the render finally landing). Kept
    // as its OWN event rather than folded into 'rung', which only fires
    // when the TARGET speed/semitones actually change -- the engine kind
    // can flip with no such change (dropping to realtime to cover an
    // uncached GUITAR-ONLY toggle at the same speed, say).
    e.addEventListener('kind', (event) => {
      engineKind = event.detail.kind;
      renderEngineKind();
      applyMetronome();
      renderStatusBar();
    });
    e.addEventListener('error', (err) => {
      // #6: surfaced in the one status bar rather than only console-logged
      // -- a render that will never build (player.js's own _changeRender
      // doc: "keep playing what is already loaded") or a play() the
      // browser silently blocked used to leave the screen showing
      // "playing" or an unfulfillable target with nothing visible to say
      // why. See statusBarState's own doc for where this ranks.
      console.error('practice.js: engine error', err.detail?.error);
      engineError = describeEngineError(err.detail?.error);
      renderStatusBar();
      // A blocked play() rolls the ENGINE's own `playing` back to false
      // (player.js's `_verifyResumed`) — this screen's `playing` is a
      // separate, optimistically-set local flag (module doc, decision 3)
      // and has no other way to learn the engine gave up. Left unsynced,
      // the screen would keep showing "playing" -- ring animating, foot
      // icon lit -- over audio that will never start.
      if (typeof engine.playing === 'boolean' && !engine.playing && playing) {
        playing = false;
        renderCheap();
        renderFootIcon();
      }
    });
    // Speed and shift BEFORE loadSection: for the buffer engine they
    // decide WHICH file is fetched, so setting them afterwards would
    // fetch the wrong render and then immediately replace it.
    e.setSpeedPct(speedPct);
    e.setSemitones(shift);
    try {
      // sectionLoadParams() reads `guitarOnly` fresh -- toggling the
      // "Guitar only" control before the very first play() lands here
      // already pointed at the isolated clip, not the mix.
      await e.loadSection(sectionLoadParams());
    } catch (err) {
      try { e.destroy(); } catch { /* never got far enough to have a graph */ }
      throw err;
    }
    return e;
  }

  function ensureEngine() {
    if (!engineInitPromise) {
      engineInitPromise = (async () => {
        // Phase 2, Group J: PRACTISING plays the pre-rendered cache with a
        // native, sample-exact loop (CLAUDE.md invariant 9). Phase 1.5:
        // HybridEngine (player.js) is what actually holds that discipline
        // now -- it plays instantly on the real-time stretcher whenever the
        // cache is cold (the first load, or ANY later press landing on an
        // uncached rung/shift/source), and hard-cuts to the sample-exact
        // loop at the next loop boundary once the render lands. This one
        // call replaces what used to be a try-buffer-catch-realtime
        // fallback here: HybridEngine's own loadSection() never throws for
        // "no render cache yet" (a real fallback, not a failure); the
        // catch below still guards the genuinely rare case where NEITHER
        // engine can load at all (the browser refuses AudioWorklet
        // outright, or the audio isn't bound).
        const e = await startEngine('hybrid');
        if (unmounted) {
          // The screen is already gone -- destroy immediately and never
          // wire it up (no `engine` assignment, no engineReady, no
          // renderEngineKind/applyMetronome/sendProgramChange below). See
          // the `unmounted` declaration above for the bug this closes.
          try { e.destroy(); } catch { /* already on its way out */ }
          return;
        }
        engine = e;
        engineKind = engine.kind;
        engineReady = true;
        renderEngineKind();
        // A metronome switched on before the first play() has been waiting
        // for exactly this: an engine, and therefore an AudioContext to
        // schedule against. No-op when it was never switched on.
        applyMetronome();
        // #3: auto-apply the patch that applies at THIS section's own
        // start. tick() below takes over from here for anything crossed
        // while playing -- this call is what covers the section before
        // the first play() (there is no 'playing' tick yet to do it).
        // sendProgramChange's own doc covers the toggle/degrade --
        // fire-and-forget, never blocks audio on a MIDI round trip.
        applyPatchAt(section.start_s);
      })().catch((err) => {
        // Neither engine could load -- the browser may refuse AudioWorklet
        // outright, or the audio may not be bound. Degrade to local-only
        // state rather than fail the whole screen. See module doc.
        console.warn(`practice.js: no audio engine available (${err && err.message}) — controls update local state only, no audio.`);
      });
    }
    return engineInitPromise;
  }

  /**
   * The engine's rung moved, or it started heading for a new one (player.js
   * fires 'rung' for both). This is the ONE place the screen learns that a
   * pressed speed has actually become audible -- everything that is a
   * property of the sound rather than of the press hangs off it:
   *
   *  - the ladder's own speed, so a clean rep is credited to the rung the
   *    recording was really playing at;
   *  - the metronome's timing, re-read through the new clock.
   */
  function onRung(detail) {
    // Only once the press has LANDED. While `pending` is true the engine is
    // still on the old rung and the ladder must not be dragged back to it --
    // `onPass`'s auto-advance moves the ladder itself at a seam, and that
    // advance is already correct for the lap that just finished.
    if (!detail.pending && detail.speedPct !== ladder.speed) ladder.setSpeed(detail.speedPct);
    // The rung that just became audible stretched every beat with it. The
    // beats themselves are source seconds and did not move -- only the
    // clock they are read through -- so this is a re-time, never a re-fit.
    retimeMetronome();
    renderDiscrete();
    // Every event that can flip `engine.pending` fires 'rung' (a press
    // latching a new target, a swap adopted at its seam, an error rolling
    // the target back, restartSection adopting a queued swap) -- so this is
    // the one place that needs to re-check the swap-waiting status text,
    // rather than each caller remembering to.
    renderStatusBar();
  }

  function onPass() {
    // The ladder decides whether this lap counted and whether it moved the
    // rung -- and it can only ever be asked here, at a seam the ENGINE
    // reported (player.js owns what a pass is; this screen never counts one
    // from its own timer). That is what makes "speed changes at the
    // boundary, never mid-loop" structural rather than remembered.
    const { clean, advanced } = ladder.pass_();
    repCount += 1;
    // TEMP diagnostic for the 2026-09-12 "sine noise after the first loop"
    // hunt -- remove once the repeat on tutti-in-fila/1431dc68@60% is
    // understood.
    console.debug(`[practice] onPass clean=${clean} advanced=${advanced ? `${advanced.from}%->${advanced.to}%` : 'no'}`);

    post('/reps', {
      id: newRepId(), // client-minted: a retried POST of the same id is a harmless no-op
      song: payload.slug,
      section: section.id,
      setlist: payload.setlist ? payload.setlist.id : undefined,
      // The speed and shift the lap was actually PLAYED at, not the ones
      // last pressed. FOUND LIVE 2026-09-11: these used to be `speedPct`/
      // `shift`, which move the instant a button is pressed while the
      // engine keeps playing the old render until its replacement is built
      // -- so reps were filed against a rung the room never made. The
      // ledger is append-only and is the only irreplaceable file here
      // (CLAUDE.md), which is what makes getting this right non-optional.
      speed: audibleSpeedPct(),
      semitones: engineReady && typeof engine.semitones === 'number' ? engine.semitones : shift,
      pass: true,
      clean,
      loop_s: loopDurationPlayback(),
      source: 'ui',
    }).then((res) => {
      lastRepId = res.id;
      lastRepWasClean = clean;
    }).catch((err) => console.error('practice.js: POST /reps failed', err));

    // `unmounted`: a rep counted on the way out is posted, and nothing else moves.
    if (advanced && !unmounted) {
      advanceInfo = { oldSpeed: advanced.from, newSpeed: advanced.to, earnedAt: new Date() };
      speedPct = advanced.to;
      commitSpeedAtSeam();
      advancing = true;
      clearTimeout(advanceTimer);
      advanceTimer = setTimeout(() => {
        advancing = false;
        renderDiscrete();
      }, 4000);
    }
    renderDiscrete();
  }

  // FOUND LIVE 2026-09-07 (Phase 1, G2): a second, orphaned copy of the
  // exact eager-IIFE-at-mount-time engine load that ensureEngine() (above)
  // was already written to replace -- it ran unconditionally, outside any
  // user gesture, creating a SECOND AudioContext that never gets resumed
  // (browsers suspend a context created outside a gesture callback) and
  // assigning the same `engine`/`engineReady` variables ensureEngine()
  // uses, racing with it. Removed rather than left duplicated further:
  // ensureEngine() is the one real load path (called lazily from
  // play_pause below), and was already doing everything this dead copy
  // attempted, correctly.

  // ---- per-frame redraw; the engine owns the position (module doc, decision 3) ----
  let rafId = null;
  let lastWaveDrawTs = 0;
  function tick(ts) {
    if (playing) {
      // `patch_changes` are source seconds, and so is the position. The
      // lead-in resolves to the section's own start, not whatever precedes it.
      const s = engineReady ? engine.sourcePosition() : null;
      if (s != null) applyPatchAt(patchPosition(s, audibleSpeedPct(), section));
    }
    renderCheap();
    if (ts - lastWaveDrawTs > 66) {
      lastWaveDrawTs = ts;
      renderWave();
    }
    rafId = requestAnimationFrame(tick);
  }
  rafId = requestAnimationFrame(tick);

  // Start building the starting rung now, not on the first play press, so
  // play usually lands on the sample-exact cache instead of the live
  // stretcher. `warm=1` never sends the audio (server.py's `_render`).
  fetch(`${renderUrl(sectionLoadParams(), speedPct, shift)}&warm=1`).catch(() => {
    // best-effort: play() asks again and handles a cold cache itself
  });

  // ---- action wiring (module doc, decision 4) ----
  // Every trigger — the foot chips and transpose buttons above (source
  // 'ui'), and keyboard/MIDI once keys.js/midi.js are wired — calls
  // actions.dispatch(), which fans out to whatever this screen subscribed
  // via on() below. There is exactly one implementation per action name
  // (CLAUDE.md's "one action table shared by mouse, keyboard and MIDI,
  // never two") — this screen's own buttons are not a private shortcut
  // around that table.
  const unsubs = [];
  function bind(name, handler) { unsubs.push(on(name, handler)); }

  const handlers = {
    play_pause() {
      playing = !playing;
      // Any press answers the autoplay hint: it was only ever "press Play".
      if (autoplayBlocked) { autoplayBlocked = false; renderStatusBar(); }
      renderCheap();
      renderFootIcon(); // Q1: the chip's icon swaps live on the ACTUAL playing state
      if (playing) {
        // A fresh attempt supersedes whatever the last one's engine error
        // said -- same reasoning as the 'rendering' listener above.
        if (engineError) { engineError = null; renderStatusBar(); }
        // Called synchronously, same call stack as the click/keydown that
        // reached here -- ensureEngine()'s AudioContext gets created and
        // resumed as a direct consequence of this user gesture. Do not
        // await this before returning; play() fires once loadSection
        // resolves, whether that is on this press (first time) or already
        // settled (every press after).
        ensureEngine().then(() => {
          if (engineReady && playing) engine.play();
          applyMetronome();
        });
      } else if (engineReady) {
        engine.countTail?.(); // stopped just short of the end: that was a rep
        engine.pause();
        // Clicks are scheduled up to 400ms ahead on the audio thread, so
        // pausing has to withdraw them: otherwise the room keeps ticking
        // after the music stops.
        if (metronome) metronome.stop();
      }
    },
    next_section() { gotoSibling(1); },
    prev_section() { gotoSibling(-1); },
    // `speedPct` is the TARGET from here on -- what was asked for. The
    // ladder is NOT moved here: a rep played while the 80% render is still
    // building was played at 50%, and crediting it to 80% would put a
    // number in the ledger that the recording never made. `ladder.setSpeed`
    // moves on the engine's own 'rung' event instead, when the new speed is
    // actually audible. See onRung() below.
    speed_up() {
      speedPct = clampSpeed(speedPct + cfg.ladderStep);
      commitSpeed();
      renderDiscrete();
    },
    speed_down() {
      speedPct = clampSpeed(speedPct - cfg.ladderStep);
      commitSpeed();
      renderDiscrete();
    },
    retract_rep() {
      // Nothing logged yet means the lap in flight is the one being
      // disowned -- with auto-confirm on, that is the human's "not this
      // one", and it stops the pass about to fire from counting. Once a
      // rep IS logged, the same key retracts THAT, which is the ledger's
      // own append-only retraction (never a deletion).
      if (!lastRepId) {
        ladder.dirty();
        renderDiscrete();
        return;
      }
      post('/reps', {
        id: newRepId(), song: payload.slug, section: section.id, speed: speedPct, semitones: shift,
        setlist: payload.setlist ? payload.setlist.id : undefined,
        pass: false, clean: false, loop_s: 0, source: 'ui',
        retracted: true, retracts: lastRepId,
      }).catch((err) => console.error('practice.js: POST /reps (retract) failed', err));
      repCount = Math.max(0, repCount - 1);
      if (lastRepWasClean) ladder.retract();
      lastRepId = null;
      lastRepWasClean = false;
      renderDiscrete();
    },
    confirm_clean() {
      // Armed for whichever lap is in flight. With auto-confirm on (the
      // default) this is a no-op that also un-does a `retract_rep` pressed
      // a moment too early; with it off, it is the only thing that makes a
      // lap count.
      ladder.confirm();
      renderDiscrete();
    },
    // Back to the section's beginning (lead-in included); keeps playing if
    // `playing` is true, stays paused if it is false -- a foot-strip chip
    // now (module doc, decision 4), not just the 'r' key, so this is hit
    // far more often than before. `playing` is passed to engine.
    // restartSection() explicitly because RealtimeEngine has no playing
    // state of its own to read it back from (see that method's own doc,
    // FOUND LIVE 2026-09-10).
    restart_section() {
      if (engineReady) {
        if (playing) engine.countTail?.();
        engine.restartSection(playing);
      }
      // Playback jumped; anything already scheduled belongs to the lap
      // that no longer exists. The next tick re-reads the position.
      if (metronome) metronome.resync();
      advancing = false;
      clearTimeout(advanceTimer);
      renderDiscrete();
    },
    metronome_toggle() { toggleMetronome(); },
    auto_advance_toggle() { toggleAutoAdvance(); },
    transpose_up() {
      shift = clampShift(shift + 1);
      commitShift();
      persistShift();
      renderDiscrete();
    },
    transpose_down() {
      shift = clampShift(shift - 1);
      commitShift();
      persistShift();
      renderDiscrete();
    },
    help() { toggleHelp(); },
  };
  for (const name of Object.keys(handlers)) bind(name, handlers[name]);

  // full_song is excluded from next/prev cycling (manifest.Section.
  // full_song's docstring): it's a rep counter for the whole recording,
  // not a practice target to step through alongside the real sections. If
  // the CURRENTLY practised section is itself full_song (reached directly,
  // not via cycling), it has no place in this list either -- idx stays -1
  // and next/prev is a no-op, which is the honest answer for "what's next
  // after the entry that isn't part of the rotation at all".
  function gotoSibling(dir) {
    const ordered = orderSections(payload.sections.filter((s) => !s.full_song));
    const idx = ordered.findIndex((s) => s.id === section.id);
    if (idx === -1) return;
    const next = ordered[(idx + dir + ordered.length) % ordered.length];
    go(`#/practice/${encodeURIComponent(payload.slug)}/${encodeURIComponent(next.id)}`);
  }

  renderAll();

  // #8: start playing automatically on entering the practice screen.
  // Reuses the exact play_pause() path a real press takes (module doc's
  // "one action table" rule) rather than a parallel autoplay-only code
  // path -- behaviourally identical to "the first press happened for you".
  //
  // A freshly-created AudioContext refuses to resume outside a real user
  // gesture -- ensureEngine()'s own "FOUND LIVE 2026-09-06" doc above names
  // this exact hazard -- and navigating here is NOT a gesture by the time
  // this line runs: app.js's route() is async, reached via a `hashchange`
  // event, and both end any pending user activation well before mount()
  // is ever called. Whether the resume lands anyway depends entirely on
  // the browser's own autoplay heuristics for THIS origin (Chrome allows
  // it once a site has enough Media Engagement history -- exactly what a
  // personal, daily-used tool accumulates), so this is tried, not
  // guaranteed, and VERIFIED rather than assumed: once ensureEngine()
  // settles, an AudioContext still stuck 'suspended' rolls `playing` back
  // to false rather than leaving the screen showing "playing" with no
  // sound behind it -- precisely the failure mode ensureEngine()'s own doc
  // already names once, for the eager-load case this guards a new one of.
  handlers.play_pause();
  ensureEngine().then(() => {
    if (playing && (!engine || !engine.ctx || engine.ctx.state !== 'running')) {
      playing = false;
      if (engineReady) { try { engine.pause(); } catch { /* never got a node */ } }
      renderCheap();
      renderFootIcon();
      // Say so, rather than fail silently (docs/11 A): the browser wants a
      // real gesture first, and the status bar names the one that works.
      autoplayBlocked = true;
      renderStatusBar();
    }
  });

  (payload.peaks_url ? get(payload.peaks_url) : Promise.reject(new Error('no audio yet')))
    .then((data) => { peaks = data; renderWave(); }).catch(() => { peaks = null; renderWave(); });

  const resizeObserver = new ResizeObserver(() => renderWave());
  resizeObserver.observe(waveHost);

  // The LAYOUT follows the window by itself (css/practice.css's media queries); only the few
  // words that are shorter on a phone (renderDiscrete, the autoplay hint) need redrawing when a
  // resize or a rotation crosses the breakpoint.
  let layoutCompact = isCompact();
  function onLayoutChange() {
    const now = isCompact();
    if (now === layoutCompact) return;
    layoutCompact = now;
    renderDiscrete();
    renderStatusBar();
  }
  window.addEventListener('resize', onLayoutChange);

  return function unmount() {
    unmounted = true;
    cancelAnimationFrame(rafId);
    clearTimeout(advanceTimer);
    clearTimeout(shiftPersistTimer);
    resizeObserver.disconnect();
    window.removeEventListener('resize', onLayoutChange);
    closeSheet();
    overlays.closeAny();
    document.removeEventListener('visibilitychange', holdScreen);
    if (wakeLock) { try { wakeLock.release(); } catch { /* already released */ } wakeLock = null; }
    unsubMidi();
    unsubDevices();
    unsubNotice();
    releaseInput();
    offLiveBanner();
    for (const unsub of unsubs) unsub();
    if (metronome) {
      // Before the engine: destroy() silences whatever is still scheduled
      // and drops the gain node, and both live on the engine's context.
      try { metronome.destroy(); } catch { /* never fully built */ }
      metronome = null;
    }
    if (engine) {
      // Leaving with the lap all but finished (next section, back to the song) counts it.
      if (playing) { try { engine.countTail?.(); } catch { /* nothing loaded */ } }
      try { engine.destroy(); } catch (err) { /* already torn down or never finished loading */ }
    }
  };
}
