/**
 * screens/song-mobile.js — the pieces of the ONE song screen that every width shares (docs/11 C).
 *
 * This used to be a second song screen: song.js handed a phone over to its own mount(). It is
 * not a screen any more. song.js has the one mount() for every width; this module holds the parts
 * that started life on the phone and are now the base everywhere:
 *
 *   - the section LIST, each row with a big Practice button (sectionListHtml);
 *   - the EDIT form (editFormHtml / wireEditForm): name, "Change start / end" (the wizard),
 *     Practice this, the practice ladder as four explained rows, and Delete in red at the end.
 *     Exact seconds and snap are the wizard's. The practice screen's gear draws it; a wide song
 *     screen draws it inline, beside the lane editor;
 *   - the song's ⋯ menu (songMenuHtml): practice history; for the owner, the recording's tuning
 *     and a red Delete song at the bottom;
 *   - "+ Add section", a three-step wizard on EVERY width (openWizard): Start here -> End here ->
 *     Name it. The waveform scrolls under a fixed cursor (one finger pans, two pinch to zoom, a
 *     tap places the cursor, "Listen" plays from it), so there is no hidden gesture that creates
 *     anything. (A wide screen ALSO has the lanes, where dragging across empty space still makes
 *     a section — that gesture lives in song.js and sections.js, not here.)
 *   - one overlay at a time (createOverlays): a sheet or the wizard, closed by Escape, a tap
 *     outside, or opening another.
 *
 * It owns no server behaviour: every write goes back through song.js (one PUT/DELETE
 * /songs/{id}/sections/{key} path, the same full-replace body). Section positions stay in SOURCE
 * seconds (CLAUDE.md, "Two clocks"); the wizard's listen engine is the real-time one the preview
 * uses and writes nothing to the ledger.
 */
import { drawWave, SONG_WAVE_OPTS } from '../wave.js';
import { drawGrid, sizeCanvas, viewX, positionAt, slicePeaksToWindow, snapToGrid } from '../timeline.js';
import { createEngine } from '../player.js';
import { escapeHtml, relativeLabel } from '../ui.js';
import { KNOWN_TUNINGS, prettyTuning } from '../tuning.js';
import { rungs, MAX_SPEED_PCT } from '../ladder.js';

// The app's one breakpoint (web/layout.js), re-exported for song.js and the tests.
export { PHONE_QUERY, isPhone } from '../layout.js';

export const MIN_SECTION_S = 0.3;
const MAX_ZOOM = 64;
// Edit-form dropdowns (Paolo, live 2026-09-06: "dropdown rather than free text so I can select
// more quickly"). SPEED_OPTIONS backs both Start and Target, a wider floor than the preview rungs
// since a genuinely hard passage may start well under 50%, and up to the app's ceiling
// (ladder.js, 140%) so a Target can sit above the record's own speed.
export const SPEED_OPTIONS = Array.from({ length: (MAX_SPEED_PCT - 10) / 5 + 1 }, (_, i) => 10 + i * 5); // 10..140 by 5
export const STEP_OPTIONS = [1, 2, 2.5, 5, 10, 15, 20];
export const REPS_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/** order() mirrored client-side: (start_s, -duration), display order only. Containment
 *  (`lane`/`ancestors`) is the server's, never recomputed here. */
export function orderSections(list) {
  return [...list].sort((a, b) => a.start_s - b.start_s || (b.end_s - b.start_s) - (a.end_s - a.start_s));
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

/** 83.4 -> "1:23.4" */
export function fmtTime(s) {
  const t = Math.max(0, s);
  const m = Math.floor(t / 60);
  const rest = t - m * 60;
  return `${m}:${rest.toFixed(1).padStart(4, '0')}`;
}
function bpb(tempo) {
  const n = parseInt(String(tempo.time_signature).split('/')[0], 10);
  return Number.isFinite(n) && n > 0 ? n : 4;
}
/** 83.4 -> "1:23" (the list; the wizard shows tenths) */
export function clock(s) { const t = Math.round(Math.max(0, s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }
/** "17.2" (bar.beat) or '' with no tempo — the same bar maths the ruler draws. */
export function barBeat(t, tempo) {
  if (!(tempo && tempo.bpm > 0)) return '';
  const beats = (t - tempo.grid_offset_s) / (60 / tempo.bpm);
  const n = bpb(tempo);
  return `${Math.floor(beats / n) + 1}.${(((Math.floor(beats) % n) + n) % n) + 1}`;
}

/** `<option>`s for a fixed preset list, always including `current` even when it falls outside
 *  the preset (an older or hand-typed value): a plain `<select>` silently shows its first option
 *  when nothing matches, which would misreport what is stored. */
export function selectOptions(presets, current, fmt = (v) => String(v)) {
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values.map((v) => `<option value="${v}"${v === current ? ' selected' : ''}>${fmt(v)}</option>`).join('');
}

/** How long a section is, for the list: "45 s", "3 min 22 s", "3 min". Rounded to whole seconds
 *  before splitting, so 59.6 s is "1 min", never "60 s". */
export function durationLabel(seconds) {
  const t = Math.round(Math.max(0, seconds));
  const m = Math.floor(t / 60);
  const sec = t % 60;
  if (!m) return `${sec} s`;
  return sec ? `${m} min ${sec} s` : `${m} min`;
}

/** A section's progress, the song list's way (dashboard.js rowView): "Not started" when my ledger
 *  has no rep of it -- an empty 0% bar reads as "tried and failed" -- otherwise the up-to-speed
 *  bar (`reached`, practice.reached, from the server), when it was last played, and "getting
 *  rusty" for one learned and left for two weeks. */
function progressHtml(s) {
  if (!s.last_practised && !(s.reached > 0)) return '<span class="s-prog s-prog--none">Not started</span>';
  const pct = Math.round((s.reached ?? 0) * 100);
  const when = relativeLabel(s.last_practised);
  return `<span class="s-prog"><span class="s-track"><span class="s-fill${pct >= 100 ? ' s-fill--done' : ''}" style="width:${Math.min(100, pct)}%"></span></span><span class="s-pct">${pct}%</span>${
    when ? `<span class="s-when">${when}</span>` : ''}${
    s.is_cold ? '<span class="ui-badge d-rusty" title="Learned, but not played in 2 weeks">getting rusty</span>' : ''}</span>`;
}

const PLAY_ICON = '<svg width="16" height="18" viewBox="0 0 16 18" aria-hidden="true"><path d="M2 1.5v15l13-7.5z" fill="currentColor"/></svg>';

export const EMPTY_LIST_HTML = '<div class="s-empty" data-empty>No sections yet. Use <b>+ Add section</b> to mark the part you want to loop.</div>';

/**
 * The section list: one row per section, nested ones indented by depth. Tapping the row opens
 * practice on a phone and SELECTS it on a wide screen (listTapAction below); under
 * the name, how long it is (not its bars: 2026-12-22) and its progress, so you can see at a glance
 * where to practise next. Practice is a rounded-square play button. There is no Edit button: a
 * section is edited from the practice screen's gear. `selectedId`'s row carries aria-current.
 */
export function sectionListHtml(sections, tempo, selectedId = null) {
  if (!sections.length) return EMPTY_LIST_HTML;
  return sections.map((s) => {
    const depth = s.ancestors ? s.ancestors.length : 0;
    const id = escapeHtml(s.id);
    return `
      <div class="ui-row s-row" data-row="${id}" aria-current="${s.id === selectedId ? 'true' : 'false'}"${depth ? ` style="padding-left:${depth * 14}px"` : ''}>
        <button type="button" class="ui-row-main s-row-main" data-select="${id}">
          <span class="ui-row-name">${escapeHtml(s.name)}</span>
          <span class="ui-row-sub s-dur">${durationLabel(s.end_s - s.start_s)}</span>
          ${progressHtml(s)}
        </button>
        <button type="button" class="ui-btn ui-btn--primary s-play" data-practice="${id}" aria-label="Practice ${escapeHtml(s.name)}">${PLAY_ICON}</button>
      </div>`;
  }).join('');
}

/**
 * What a tap on the section list does. `practiceId` is the play button's section, `rowId` the row's
 * (anywhere on it, its padding included). The play button practises on every width. The rest of the
 * row opens practice on a phone (Paolo, 2026-12-22: "tap on it and go into the practice mode") --
 * a phone has no inspector, so selecting there showed nothing -- and SELECTS on a wide screen,
 * where the selection drives the lane tile, the waveform box and the inline edit form.
 * @returns {{practice: string} | {select: string} | null}
 */
export function listTapAction({ practiceId = null, rowId = null }, phone) {
  if (practiceId) return { practice: practiceId };
  if (!rowId) return null;
  return phone ? { practice: rowId } : { select: rowId };
}

/** The practice ladder's four settings, each a row: what it is, what it does, its dropdown. */
const LADDER_ROWS = [
  { f: 'start_speed', title: 'Start speed', hint: 'Where practice begins.', options: SPEED_OPTIONS, pct: true },
  { f: 'target_speed', title: 'Target speed', hint: 'Where the ladder stops.', options: SPEED_OPTIONS, pct: true },
  { f: 'ladder_step', title: 'Step', hint: 'Added each time you move up.', options: STEP_OPTIONS, pct: true },
  { f: 'reps_to_advance', title: 'Reps', hint: 'Clean passes in a row before the speed goes up.', options: REPS_OPTIONS, pct: false },
];

/**
 * The edit form for one section. `mode` 'sheet' (ends with Done) or 'inline' (a wide song
 * screen, beside the lanes: no Done, it is always there).
 *
 * Name, start/end (the wizard), Practice this, the practice ladder as four explained rows, and
 * Delete in red at the end. No Advanced fold (Paolo, 2026-12-22): the exact seconds and the snap
 * live in "Change start / end", which is where a span is edited, and the ladder is what you came
 * to change. No notes field either; a note already stored is still echoed on every save.
 *
 * @param {object} sec the section
 * @param {{sections?: object[], practice: object, tempo: object, mode?: 'sheet'|'inline',
 *          practiceButton?: boolean}} opts `practiceButton` false drops "Practice this": the
 *          practice screen's gear draws this form, and you are already practising.
 */
export function editFormHtml(sec, { sections = [], practice, tempo, mode = 'sheet', practiceButton = true }) {
  const hasTempo = !!(tempo && tempo.bpm > 0);
  const parent = sec.ancestors && sec.ancestors.length
    ? sections.find((s) => s.id === sec.ancestors[sec.ancestors.length - 1])
    : null;
  const current = {
    start_speed: sec.start_speed ?? sec.default_start_speed ?? practice.start_speed,
    target_speed: sec.target_speed,
    ladder_step: sec.ladder_step ?? practice.ladder_step,
    reps_to_advance: sec.reps_to_advance ?? practice.reps_to_advance,
  };
  const ladder = LADDER_ROWS.map((r) => `
        <label class="s-lrow"><span class="s-lrow-text"><b>${r.title}</b><small>${r.hint}</small></span><select class="ui-field mono s-lrow-select" data-f="${r.f}">${selectOptions(r.options, current[r.f], r.pct ? (v) => `${v}%` : undefined)}</select></label>`).join('');
  return `
    <div class="s-form" data-edit-form="${escapeHtml(sec.id)}">
      ${mode === 'inline' ? '<div class="ui-lbl">Section</div>' : ''}
      <label class="s-fl"><span class="ui-lbl">Name</span><input class="ui-field" data-f="name" value="${escapeHtml(sec.name)}"></label>
      ${parent ? `<div class="ui-sub" data-parent>Inside &ldquo;${escapeHtml(parent.name)}&rdquo;</div>` : ''}
      <div class="s-range">
        <div class="s-range-text"><b class="mono">${fmtTime(sec.start_s)} &ndash; ${fmtTime(sec.end_s)}</b>
          ${hasTempo ? `<span class="ui-sub mono">bars ${barBeat(sec.start_s, tempo)}&ndash;${barBeat(sec.end_s, tempo)}</span>` : ''}</div>
        <button type="button" class="ui-btn ui-btn--ghost" data-range>Change start / end</button>
      </div>
      ${practiceButton ? '<button type="button" class="ui-btn ui-btn--primary s-big" data-go>&#9654; Practice this</button>' : ''}
      <div class="s-ladder"><div class="ui-lbl">Practice ladder</div>${ladder}
      </div>
      ${sec.full_song ? '' : `<div class="s-goback">
        <label class="s-lrow s-goback-row"><span class="s-lrow-text"><b>Go back to</b><small>Clean reps at this speed and above stop counting. Your history keeps them.</small></span><select class="ui-field mono s-lrow-select" data-rewind-speed>${goBackOptions(sec, practice).map((v) => `<option value="${v}">${v}%</option>`).join('')}</select></label>
        <div class="s-goback-act"><button type="button" class="ui-btn" data-rewind>Go back&hellip;</button></div>
      </div>`}
      <div class="ui-err" data-err role="status"></div>
      ${sec.full_song
        ? '<div class="ui-sub">The whole-song entry can&rsquo;t be deleted &mdash; change its start/end to trim a long intro or outro.</div>'
        : '<button type="button" class="ui-btn ui-btn--danger s-big" data-delete>Delete section&hellip;</button>'}
      ${mode === 'sheet' ? '<button type="button" class="ui-btn s-big" data-close>Done</button>' : ''}
    </div>`;
}

/**
 * "Go back to" (2026-12-22): the speeds a section can go back to -- its own ladder, Start to
 * Target, with the defaults the ladder uses for an unset Start or Step.
 * @returns {number[]}
 */
export function goBackOptions(sec, practice) {
  return rungs({
    startSpeed: sec.start_speed ?? sec.default_start_speed ?? practice.start_speed,
    ladderStep: sec.ladder_step ?? practice.ladder_step,
    targetSpeed: sec.target_speed,
  });
}

/**
 * Go back to `speed` on one section: ask, then append ONE mark to my ledger -- not a rep (no
 * pass, no clean rep, no time), just "from here on, my earlier clean reps at this speed and
 * above stop counting" (ledger.py `latest_rewind`). Nothing is deleted. The caller re-reads
 * where the section resumes; that is the server's answer, never worked out here.
 * @param {{speed: number, song: string, section: string, setlist?: string}} what
 * @param {{ask: Function, post: Function, newId: () => string}} deps  `ask` is web/confirm.js confirmDialog
 * @returns {Promise<boolean>} whether it was written
 */
export async function goBack({ speed, song, section, setlist }, { ask, post, newId }) {
  const ok = await ask({
    title: `Go back to ${speed}%`,
    body: `Your clean reps at ${speed}% and above stop counting toward this section's speed, and `
      + `practice picks up from ${speed}%. Your practice history keeps every rep.`,
    confirmLabel: 'Go back',
  });
  if (!ok) return false;
  await post('/reps', {
    id: newId(), song, section, speed, rewind_to: speed, semitones: 0,
    pass: false, clean: false, loop_s: 0, source: 'ui', ...(setlist ? { setlist } : {}),
  });
  return true;
}

/** Fields the edit form commits as numbers, and how each is read. */
export const NUMERIC_FIELDS = {
  start_s: parseFloat, end_s: parseFloat,
  start_speed: parseFloat, target_speed: parseFloat, ladder_step: parseFloat,
  reps_to_advance: (v) => parseInt(v, 10),
};

/**
 * What one changed field of the edit form sends, or null for nothing (an empty name, a number
 * that does not parse). Pure, so the rules are tested without a DOM.
 */
export function editFieldPatch(field, raw) {
  if (field === 'name') {
    const v = String(raw ?? '').trim();
    return v ? { name: v } : null;
  }
  if (field === 'notes') return { notes: String(raw ?? '') };
  const parse = NUMERIC_FIELDS[field];
  if (!parse) return null;
  const v = parse(String(raw ?? ''));
  return Number.isFinite(v) ? { [field]: v } : null;
}

/** Fields that only label a section; every other one changes what the practice screen plays
 *  (the span, the snap, or the ladder the server resumes it from). */
const LABEL_FIELDS = new Set(['name', 'notes']);

/**
 * Does this saved patch change how the section plays? The practice screen re-reads its payload
 * when it does, because the resume speed is derived server-side from the ledger and the section's
 * ladder (songs.py `_resume`), never recomputed in the browser.
 */
export function editChangesPlayback(partial) {
  return Object.keys(partial ?? {}).some((k) => !LABEL_FIELDS.has(k));
}

/**
 * Wire an edit form drawn by editFormHtml inside `scope`.
 * @param {HTMLElement} scope
 * @param {{save: (partial: object) => Promise<any>, remove?: () => Promise<any>,
 *          changeRange: () => void, practice: () => void, close?: () => void,
 *          goBack?: (speed: number) => Promise<any>}} h
 */
export function wireEditForm(scope, h) {
  const errEl = scope.querySelector('[data-err]');
  const say = (text) => { if (errEl) errEl.textContent = text; };
  const run = async (fn, verb) => {
    say('');
    try { await fn(); } catch (err) { say(`Could not ${verb}: ${(err && err.message) || 'unknown error'}`); }
  };
  for (const input of scope.querySelectorAll('[data-f]')) {
    input.addEventListener('change', () => {
      const patch = editFieldPatch(input.dataset.f, input.value);
      if (patch) run(() => h.save(patch), 'save');
    });
  }
  scope.querySelector('[data-go]')?.addEventListener('click', () => h.practice());
  scope.querySelector('[data-range]')?.addEventListener('click', () => h.changeRange());
  scope.querySelector('[data-close]')?.addEventListener('click', () => h.close?.());
  scope.querySelector('[data-delete]')?.addEventListener('click', () => { if (h.remove) run(() => h.remove(), 'delete'); });
  scope.querySelector('[data-rewind]')?.addEventListener('click', () => {
    const speed = parseFloat(scope.querySelector('[data-rewind-speed]')?.value ?? '');
    if (h.goBack && Number.isFinite(speed)) run(() => h.goBack(speed), 'go back');
  });
}

/**
 * The song settings sheet: Practice history for everyone. The song's owner also gets the tuning the
 * recording was made in -- fixable when it was entered wrong -- and, last and in red, Delete song
 * (2026-12-22: no Advanced fold; the delete still opens its confirm dialog, song-delete.js).
 * It is called "tuning", never a key: D standard says how the instrument is tuned, and a song in
 * D standard can be in any key.
 *
 * @param {{owned: boolean, tuning?: string|null, needsAudio?: boolean}} opts `tuning` the declared
 *   tuning, or null; `needsAudio` offers the owner the upload a song without a recording needs.
 */
export function songMenuHtml({ owned, tuning = null, needsAudio = false }) {
  const choices = [['', 'Not set'], ...KNOWN_TUNINGS.map((t) => [t, prettyTuning(t)])];
  const known = !tuning || KNOWN_TUNINGS.includes(tuning) ? choices : [...choices, [tuning, tuning]];
  const tuningRow = `
    <label class="s-lrow"><span class="s-lrow-text"><b>Tuning of the recording</b><small>How the record was tuned, not its key. Setlists work out their transpose from it.</small></span><select class="ui-field s-lrow-select s-tuning-select" data-song-tuning>${
      known.map(([v, label]) => `<option value="${escapeHtml(v)}"${v === (tuning ?? '') ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')
    }</select></label>
    <div class="ui-err" data-song-err role="status"></div>`;
  const attach = owned !== false && needsAudio
    ? '<button type="button" class="ui-btn ui-btn--primary s-big" data-attach>Upload a recording&hellip;</button>' : '';
  return `${attach}
    <button type="button" class="ui-btn s-big" data-history>Practice history</button>${owned === false ? '' : tuningRow}
    <button type="button" class="ui-btn s-big" data-close>Close</button>${owned === false ? '' : `
    <div class="ui-sub">Delete song: removes the song from your library and from every setlist you own. Your practice history is kept.</div>
    <button type="button" class="ui-btn ui-btn--danger s-big" data-del-song>Delete song&hellip;</button>`}`;
}

/**
 * One overlay at a time: a sheet or the wizard. Opening one closes the other; Escape or a tap on
 * the backdrop closes it. The confirm dialog (web/confirm.js) stops its own Escape before it
 * reaches here.
 */
export function createOverlays(doc = document) {
  let closer = null;
  const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) closeAny(); };
  function closeAny() {
    if (!closer) return;
    const c = closer;
    closer = null;
    doc.removeEventListener('keydown', onKey);
    c();
  }
  function hold(close) {
    closeAny();
    closer = close;
    doc.addEventListener('keydown', onKey);
  }
  /** A bottom sheet on a phone, a centred dialog on a wide screen (web/ui.css). `onClose` runs
   *  however it closes (Done, the ×, Escape, a tap outside, another overlay opening). */
  function openSheet(title, bodyHtml, onClose = null) {
    const back = doc.createElement('div');
    back.className = 'ui-sheet-back';
    back.innerHTML = `<div class="ui-sheet s-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="ui-sheet-head"><span>${escapeHtml(title)}</span>
        <button type="button" class="ui-btn ui-btn--ghost s-x" data-x aria-label="Close">&times;</button></div>
      <div class="ui-sheet-body">${bodyHtml}</div></div>`;
    back.addEventListener('click', (e) => { if (e.target === back) closeAny(); });
    back.querySelector('[data-x]').addEventListener('click', closeAny);
    hold(() => { back.remove(); onClose?.(); });
    doc.body.appendChild(back);
    return back;
  }
  return { closeAny, hold, openSheet, isOpen: () => closer !== null };
}

/**
 * "+ Add section" / "Change start / end": the three-step wizard, full screen on a phone and a
 * centred panel on a wide screen (css/song.css).
 *
 * @param {{payload: object, slug: string, durationS: number, grid: object,
 *          sections: () => object[], peaks: () => any, shift: () => number,
 *          overlays: ReturnType<typeof createOverlays>,
 *          save: (s: {editing: object|null, name: string, start_s: number, end_s: number,
 *                     snapped: string}) => Promise<any>}} ctx
 * @param {object | null} editing the section whose start/end is being changed, or null for a new one
 */
export function openWizard(ctx, editing) {
  const { payload, durationS, grid } = ctx;
  const hasTempo = payload.tempo.bpm > 0;
  let step = 1;
  let startS = editing ? editing.start_s : null;
  let endS = editing ? editing.end_s : null;
  let cursor = editing ? editing.start_s : 0;
  let zoom = clamp(durationS / 24, 1, MAX_ZOOM);
  let snap = editing && ['free', 'beat', 'bar'].includes(editing.snapped) ? editing.snapped : 'free';
  let speed = 100;
  let playing = false;
  let engine = null;
  let raf = 0;
  let t0 = 0;
  let playFrom = 0;
  let playTo = 0;
  let looping = false;
  let playheadS = null;
  let name = editing ? editing.name : `Section ${ctx.sections().length}`;

  const back = document.createElement('div');
  back.className = 's-wiz-back';
  back.innerHTML = `
    <div class="sm-wiz" role="dialog" aria-modal="true" aria-label="${editing ? 'Change start and end' : 'Add a section'}">
      <div class="sm-wiz-top"><button type="button" class="ui-btn ui-btn--ghost" data-cancel>Cancel</button><b data-stepno></b><span style="width:70px"></span></div>
      <div class="sm-prompt" data-prompt></div>
      <div class="sm-hint" data-hint></div>
      <div class="sm-wave" data-wave>
        <canvas data-grid></canvas><svg data-svg preserveAspectRatio="none"></svg>
        <div data-bands></div>
        <div class="sm-mark s" data-ms hidden></div><div class="sm-mark e" data-me hidden></div>
        <div class="sm-mark p" data-mp hidden></div><div class="sm-cursor" data-cur></div>
      </div>
      <div class="sm-read"><b class="mono" data-time></b><span class="mono" data-bar></span></div>
      <div data-s12>
        <div class="sm-row2"><button type="button" class="sm-chip" data-nudge="-1">&laquo; 1s</button><button type="button" class="sm-chip" data-nudge="-0.1">&lsaquo; 0.1</button>
          <button type="button" class="sm-chip" data-nudge="0.1">0.1 &rsaquo;</button><button type="button" class="sm-chip" data-nudge="1">1s &raquo;</button></div>
        <div class="sm-row2" style="margin-top:8px"><button type="button" class="sm-chip" data-zoom="out">Zoom &minus;</button><button type="button" class="sm-chip" data-zoom="in">Zoom +</button>
          ${hasTempo ? ['free', 'beat', 'bar'].map((m) => `<button type="button" class="sm-chip" data-snap="${m}">${m}</button>`).join('') : ''}</div>
      </div>
      <div class="sm-row2">
        <button type="button" class="sm-chip" data-listen>&#9654; Listen</button>
        ${[50, 75, 100].map((v) => `<button type="button" class="sm-chip" data-speed="${v}">${v}%</button>`).join('')}
      </div>
      <div data-s3 hidden>
        <label class="s-fl"><span class="ui-lbl">Name</span><input class="ui-field" data-name value="${escapeHtml(name)}"></label>
        <div class="s-grid2" style="margin-top:10px">
          <label class="s-fl"><span class="ui-lbl">Start (seconds)</span><input class="ui-field mono" data-exact-start inputmode="decimal"></label>
          <label class="s-fl"><span class="ui-lbl">End (seconds)</span><input class="ui-field mono" data-exact-end inputmode="decimal"></label>
        </div>
      </div>
      <div class="ui-err" data-err></div>
      <div class="sm-spacer"></div>
      <button type="button" class="ui-btn ui-btn--primary s-big" data-next></button>
      <button type="button" class="ui-btn s-big" data-back-step hidden>Back</button>
    </div>`;
  const wiz = back.querySelector('.sm-wiz');
  const w = (sel) => wiz.querySelector(sel);
  const waveEl = w('[data-wave]');
  const svg = w('[data-svg]');
  const canvas = w('[data-grid]');
  const bandsEl = w('[data-bands]');
  const ms = w('[data-ms]'); const me = w('[data-me]'); const mp = w('[data-mp]'); const cur = w('[data-cur]');

  function view() {
    const widthPx = waveEl.clientWidth || 1;
    if (step === 3 && startS !== null && endS !== null) {
      const len = endS - startS;
      const span = Math.min(durationS, len * 1.3);
      const left = clamp(startS - (span - len) / 2, 0, durationS - span);
      return { startS: left, endS: left + span, widthPx };
    }
    const span = durationS / zoom;
    const left = clamp(cursor - span / 2, 0, durationS - span);
    return { startS: left, endS: left + span, widthPx };
  }
  const snapped = (t) => {
    if (snap === 'free' || !hasTempo) return t;
    return snapToGrid(t, snap === 'bar' ? grid.bars : grid.beats, snap, 0.25);
  };

  function render() {
    const v = view();
    if (waveEl.clientWidth) {
      const { ctx: g } = sizeCanvas(canvas);
      g.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      drawGrid(g, v, grid);
    }
    drawWave(svg, slicePeaksToWindow(ctx.peaks(), v.startS, v.endS, durationS), v, 0,
      { ...SONG_WAVE_OPTS, loudnessGainDb: payload.loudness_gain_db });
    const px = (t) => viewX(t, v);
    bandsEl.innerHTML = ctx.sections()
      .filter((s) => !editing || s.id !== editing.id)
      .filter((s) => s.end_s > v.startS && s.start_s < v.endS)
      .map((s) => `<div class="sm-band exist" style="left:${px(s.start_s)}px;width:${px(s.end_s) - px(s.start_s)}px"></div>`).join('')
      + (startS !== null && endS !== null
        ? `<div class="sm-band" style="left:${px(startS)}px;width:${px(endS) - px(startS)}px"></div>` : '');
    const place = (node, t) => { node.hidden = t === null; if (t !== null) node.style.left = `${px(t) - 1}px`; };
    place(ms, step >= 2 || editing ? startS : null);
    place(me, step === 3 ? endS : null);
    place(mp, playing && step === 3 ? playheadS : null);
    cur.hidden = step === 3;
    cur.style.left = `${px(cursor) - 1}px`;

    w('[data-time]').textContent = fmtTime(step === 3 ? (endS - startS) : cursor);
    w('[data-bar]').textContent = step === 3
      ? `length · ${fmtTime(startS)} – ${fmtTime(endS)}`
      : (hasTempo ? `bar ${barBeat(cursor, payload.tempo)}` : '');
    wiz.querySelectorAll('[data-snap]').forEach((b) => b.classList.toggle('on', b.dataset.snap === snap));
    wiz.querySelectorAll('[data-speed]').forEach((b) => b.classList.toggle('on', Number(b.dataset.speed) === speed));
    w('[data-listen]').classList.toggle('on', playing);
    w('[data-listen]').innerHTML = playing ? '&#9632; Stop' : (step === 3 ? '&#9654; Preview' : '&#9654; Listen');
  }

  function renderStep() {
    w('[data-stepno]').textContent = `Step ${step} of 3`;
    w('[data-s12]').hidden = step === 3;
    w('[data-s3]').hidden = step !== 3;
    w('[data-back-step]').hidden = step === 1;
    const prompt = w('[data-prompt]'); const hint = w('[data-hint]'); const next = w('[data-next]');
    w('[data-err]').textContent = '';
    if (step === 1) {
      prompt.textContent = editing ? 'Where should it start?' : 'Where does it start?';
      hint.textContent = 'Drag the waveform, or tap it, to put the orange line on the first note. Listen to check, then press Start here.';
      next.textContent = 'Start here';
      next.disabled = false;
    } else if (step === 2) {
      prompt.textContent = 'Where does it end?';
      hint.textContent = 'Move the line to the last note you want in the loop. The green line is your start.';
      next.textContent = 'End here';
    } else {
      prompt.textContent = 'Name it and save';
      hint.textContent = 'Preview plays the section on a loop. Type exact seconds to fine-tune.';
      showExact();
      next.textContent = editing ? 'Save changes' : 'Save section';
      next.disabled = false;
    }
    stop();
    render();
  }
  function updateNext() {
    if (step === 2) w('[data-next]').disabled = !(snapped(cursor) - startS >= MIN_SECTION_S);
  }

  // ---- listening (the real-time engine, no ledger, no reps)
  function stop() {
    playing = false;
    cancelAnimationFrame(raf);
    playheadS = null;
    if (engine) { try { engine.pause(); } catch { /* nothing loaded yet */ } }
    if (wiz.isConnected) render();
  }
  async function play(from, to, loop) {
    stop();
    playing = true;
    render();
    try {
      if (!engine) {
        engine = createEngine();
        engine.addEventListener('ended', () => { if (playing && !looping) stop(); });
      }
      await engine.loadSection({
        sectionId: 'wizard', audioUrl: payload.proxy_url ?? payload.audio_url, startS: from, endS: to,
        preRollS: 0, loop, slug: ctx.slug, loudnessGainDb: payload.loudness_gain_db,
      });
      if (!playing) return;
      engine.setSpeedPct(speed);
      engine.setSemitones(ctx.shift());
      engine.play();
    } catch (err) {
      playing = false;
      w('[data-err]').textContent = 'Could not play the audio here. Check the song has audio.';
      console.warn('song-mobile: preview failed', err);
      render();
      return;
    }
    playFrom = from; playTo = to; looping = loop; t0 = performance.now();
    const tick = () => {
      if (!playing) return;
      const el2 = ((performance.now() - t0) / 1000) * (speed / 100);
      const span = Math.max(0.001, playTo - playFrom);
      const pos = looping ? playFrom + (el2 % span) : Math.min(playTo, playFrom + el2);
      playheadS = pos;
      if (step !== 3) cursor = pos;
      render();
      if (!looping && pos >= playTo) { stop(); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }

  // ---- touch: one finger pans, two pinch, a tap places the cursor
  const pointers = new Map();
  let pinchDist = 0;
  let moved = 0;
  waveEl.addEventListener('pointerdown', (e) => {
    if (step === 3) return;
    waveEl.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = 0;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });
  waveEl.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    p.x = e.clientX; p.y = e.clientY;
    moved += Math.abs(dx);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) zoom = clamp(zoom * (d / pinchDist), 1, MAX_ZOOM);
      pinchDist = d;
      render();
    } else if (pointers.size === 1) {
      if (playing) stop();
      const v = view();
      cursor = clamp(cursor - (dx / v.widthPx) * (v.endS - v.startS), 0, durationS);
      render(); updateNext();
    }
  });
  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const wasSingle = pointers.size === 1;
    pointers.delete(e.pointerId);
    pinchDist = 0;
    if (wasSingle && moved < 6) {
      const rect = waveEl.getBoundingClientRect();
      cursor = clamp(positionAt(e.clientX - rect.left, view()), 0, durationS);
      if (playing) stop();
      render(); updateNext();
    }
  };
  waveEl.addEventListener('pointerup', endPointer);
  waveEl.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); pinchDist = 0; });
  waveEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = clamp(zoom * (e.deltaY > 0 ? 1 / 1.25 : 1.25), 1, MAX_ZOOM);
    render();
  }, { passive: false });

  // ---- buttons
  wiz.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.nudge) { if (playing) stop(); cursor = clamp(cursor + Number(t.dataset.nudge), 0, durationS); render(); updateNext(); }
    else if (t.dataset.zoom) { zoom = clamp(zoom * (t.dataset.zoom === 'in' ? 1.6 : 1 / 1.6), 1, MAX_ZOOM); render(); }
    else if (t.dataset.snap) { snap = t.dataset.snap; render(); updateNext(); }
    else if (t.dataset.speed) {
      speed = Number(t.dataset.speed);
      if (engine && playing) { try { engine.setSpeedPct(speed); } catch { /* not loaded */ } }
      render();
    }
  });
  w('[data-listen]').addEventListener('click', () => {
    if (playing) { stop(); return; }
    if (step === 3) play(startS, endS, true);
    else play(cursor, Math.min(durationS, cursor + 40), false);
  });
  w('[data-cancel]').addEventListener('click', () => ctx.overlays.closeAny());
  w('[data-back-step]').addEventListener('click', () => {
    if (step === 3) { step = 2; cursor = endS; endS = null; }
    else if (step === 2) { step = 1; cursor = startS; startS = editing ? startS : null; }
    renderStep(); updateNext();
  });
  w('[data-name]').addEventListener('input', (e) => { name = e.target.value; });

  // ---- exact seconds (step 3): moved here from the edit form's old Advanced fold (2026-12-22),
  // since this is where a span is edited. Parsed by editFieldPatch, the same rule the form used.
  const exactStart = w('[data-exact-start]');
  const exactEnd = w('[data-exact-end]');
  function showExact() {
    if (startS !== null) exactStart.value = `${startS.toFixed(3)} s`;
    if (endS !== null) exactEnd.value = `${endS.toFixed(3)} s`;
  }
  exactStart.addEventListener('change', () => {
    const patch = editFieldPatch('start_s', exactStart.value);
    if (patch && patch.start_s >= 0 && endS - patch.start_s >= MIN_SECTION_S) {
      startS = patch.start_s; w('[data-err]').textContent = ''; stop();
    } else {
      w('[data-err]').textContent = `Start must be a number of seconds, at least ${MIN_SECTION_S}s before the end.`;
    }
    showExact(); render();
  });
  exactEnd.addEventListener('change', () => {
    const patch = editFieldPatch('end_s', exactEnd.value);
    if (patch && patch.end_s <= durationS && patch.end_s - startS >= MIN_SECTION_S) {
      endS = patch.end_s; w('[data-err]').textContent = ''; stop();
    } else {
      w('[data-err]').textContent = `End must be a number of seconds, after the start and within the song (${fmtTime(durationS)}).`;
    }
    showExact(); render();
  });
  w('[data-next]').addEventListener('click', async () => {
    const errEl = w('[data-err]');
    if (step === 1) {
      startS = snapped(cursor); step = 2;
      if (endS !== null && endS > startS) cursor = endS; else { endS = null; cursor = startS; }
      renderStep(); updateNext();
    } else if (step === 2) {
      const e2 = snapped(cursor);
      if (e2 - startS < MIN_SECTION_S) return;
      endS = e2; step = 3; renderStep();
    } else {
      const label = (name || '').trim();
      if (!label) { errEl.textContent = 'Give it a name.'; return; }
      const same = ctx.sections().find((s) => (!editing || s.id !== editing.id)
        && Math.abs(s.start_s - startS) < 0.005 && Math.abs(s.end_s - endS) < 0.005);
      if (same) { errEl.textContent = `That is already a section: “${same.name}”.`; return; }
      w('[data-next]').disabled = true;
      try {
        await ctx.save({ editing, name: label, start_s: startS, end_s: endS, snapped: snap });
        ctx.overlays.closeAny();
      } catch (err) {
        errEl.textContent = `Could not save: ${(err && err.message) || 'unknown error'}`;
        w('[data-next]').disabled = false;
      }
    }
  });

  const ro = new ResizeObserver(() => render());
  ctx.overlays.hold(() => {
    stop();
    ro.disconnect();
    if (engine) { try { engine.destroy(); } catch { /* never fully built */ } engine = null; }
    back.remove();
  });
  document.body.appendChild(back);
  ro.observe(waveEl);
  renderStep(); updateNext();
}
