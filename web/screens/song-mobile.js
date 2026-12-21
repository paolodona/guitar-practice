/**
 * screens/song-mobile.js — the song screen on a phone (song.js hands over to this below 760px).
 *
 * The desktop screen is an editor: a zoomable waveform you drag on to make sections, lanes of
 * overlapping tiles, an always-open inspector. None of that works with a thumb — a tap on empty
 * lane space made a section every time, the form was permanently open and "Practice this" sat
 * below the fold. On a phone the song is just:
 *
 *   - a LIST of its sections, each with a big Practice button (the thing you came for);
 *   - the transpose stepper (the only per-song setting that matters when practising);
 *   - "+ Add section", which is a three-step wizard: Start here -> End here -> name it. The
 *     waveform scrolls under a fixed cursor (one finger pans, two pinch to zoom, a tap places the
 *     cursor, "Listen" plays from it), so there is no hidden gesture that creates anything;
 *   - Edit (name, change start/end through the same wizard) with the rarely-wanted things —
 *     ladder settings, notes, DELETE — folded under "Advanced";
 *   - song settings (practice history, delete song) behind the ⋯ button.
 *
 * It owns no new server behaviour: sections are the same PUT/DELETE /songs/{id}/sections/{key}
 * calls song.js makes, the transpose is the same my-overrides PUT. Tempo and volume overrides,
 * the patch lane and the preview transport are deliberately not here. Section positions stay in
 * SOURCE seconds (CLAUDE.md, "Two clocks"); the wizard's listen engine is the real-time one the
 * desktop preview uses and writes nothing to the ledger.
 */
import { del, get, put } from '../app.js';
import { withConfirm } from '../confirm.js';
import { drawWave, SONG_WAVE_OPTS } from '../wave.js';
import {
  computeGrid, drawGrid, sizeCanvas, viewX, positionAt, slicePeaksToWindow, snapToGrid,
} from '../timeline.js';
import { createEngine } from '../player.js';
import { playsInLabel } from '../tuning.js';
import { newSectionKey } from '../ids.js';

export const PHONE_QUERY = '(max-width: 760px)';
export function isPhone() { return typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches; }

const MIN_SECTION_S = 0.3;
const MAX_ZOOM = 64;
const SPEED_OPTIONS = Array.from({ length: 19 }, (_, i) => 10 + i * 5);
const STEP_OPTIONS = [1, 2, 2.5, 5, 10, 15, 20];
const REPS_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function orderSections(list) {
  return [...list].sort((a, b) => a.start_s - b.start_s || (b.end_s - b.start_s) - (a.end_s - a.start_s));
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function clampShift(v) { return clamp(Math.round(v), -6, 6); }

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
function clock(s) { const t = Math.round(Math.max(0, s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; }
/** "17.2" (bar.beat) or '' with no tempo — the same bar maths song.js draws. */
export function barBeat(t, tempo) {
  if (!(tempo && tempo.bpm > 0)) return '';
  const beats = (t - tempo.grid_offset_s) / (60 / tempo.bpm);
  const n = bpb(tempo);
  return `${Math.floor(beats / n) + 1}.${(((Math.floor(beats) % n) + n) % n) + 1}`;
}
function selectOptions(presets, current, fmt = (v) => String(v)) {
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values.map((v) => `<option value="${v}"${v === current ? ' selected' : ''}>${fmt(v)}</option>`).join('');
}

const STYLE_ID = 'song-mobile-style';
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .sm { min-height:100dvh;background:var(--ground,#0C1211);color:var(--ink,#E8EEEB);box-sizing:border-box;
      font-family:Archivo,'Helvetica Neue',Arial,sans-serif;padding:calc(8px + env(safe-area-inset-top)) 12px calc(24px + env(safe-area-inset-bottom)) }
    .sm * { box-sizing:border-box }
    .sm .mono { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace }
    .sm .lbl { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;
      color:var(--ink-3,#6A7873);font-size:10.5px }
    .sm button { font-family:inherit;touch-action:manipulation;cursor:pointer }
    .sm-top { display:flex;align-items:center;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--line,#26302E) }
    .sm-ico { width:44px;height:44px;flex:none;border-radius:8px;border:1px solid var(--line,#26302E);background:none;
      color:var(--ink-2,#9CAAA4);font-size:22px;line-height:1 }
    .sm-ttl { flex:1;min-width:0 }
    .sm-ttl b { display:block;font-size:19px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis }
    .sm-ttl span { display:block;font-size:13px;color:var(--ink-3,#6A7873);white-space:nowrap;overflow:hidden;text-overflow:ellipsis }
    .sm-shift { display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--hairline,#1C2523) }
    .sm-shift .sm-ico { width:44px;height:44px;background:var(--raised,#1B2422);border:none }
    .sm-shift .val { min-width:34px;text-align:center;font-size:20px;font-weight:600 }
    .sm-shift .cap { flex:1;min-width:0;font-size:13px;color:var(--ink-2,#9CAAA4);text-align:right }
    .sm-head { display:flex;align-items:center;justify-content:space-between;padding:14px 0 6px }
    .sm-add { min-height:44px;padding:0 14px;border-radius:8px;border:1px solid var(--accent-dim,#8A5C29);
      background:var(--accent-tint,#2A2118);color:var(--on-tint,#F0C48A);font-size:15px;font-weight:600 }
    .sm-row { display:flex;align-items:center;gap:8px;padding:10px 0;border-bottom:1px solid var(--hairline,#1C2523) }
    .sm-name { flex:1;min-width:0 }
    .sm-name b { display:block;font-size:17px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis }
    .sm-name span { display:block;font-size:11.5px;color:var(--ink-3,#6A7873);margin-top:2px;letter-spacing:.03em }
    .sm-ghost { min-height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--line,#26302E);background:none;
      color:var(--ink-2,#9CAAA4);font-size:14px }
    .sm-go { min-height:44px;padding:0 16px;border-radius:8px;border:none;background:var(--accent,#E0913F);
      color:var(--ground,#0C1211);font-size:15px;font-weight:700 }
    .sm-big { width:100%;min-height:52px;border-radius:10px;border:none;background:var(--accent,#E0913F);
      color:var(--ground,#0C1211);font-size:17px;font-weight:700 }
    .sm-big[disabled] { opacity:.35 }
    .sm-big.alt { background:none;border:1px solid var(--line,#26302E);color:var(--ink-2,#9CAAA4);font-weight:500 }
    .sm-big.danger { background:var(--warn-tint,#2A1D17);color:var(--warn,#C9805E) }
    .sm-empty { padding:22px 4px;color:var(--ink-3,#6A7873);font-size:15px;line-height:1.5 }
    .sm-fld { width:100%;min-height:46px;border-radius:8px;border:1px solid var(--line,#26302E);background:var(--sunken,#0F1614);
      color:var(--ink,#E8EEEB);font:16px Archivo,sans-serif;padding:0 12px }
    textarea.sm-fld { padding:10px 12px;min-height:84px }

    .sm-back { position:fixed;inset:0;z-index:90;background:rgba(12,18,17,.72);display:flex;align-items:flex-end }
    .sm-sheet { width:100%;max-height:88dvh;overflow-y:auto;background:var(--surface,#131B19);border-top:1px solid var(--line,#26302E);
      border-radius:14px 14px 0 0;padding:14px 14px calc(16px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:12px }
    .sm-sheet h3 { margin:0;font-size:17px;font-weight:600 }
    .sm-sheet details { border:1px solid var(--hairline,#1C2523);border-radius:10px;padding:0 12px }
    .sm-sheet summary { min-height:46px;display:flex;align-items:center;color:var(--ink-2,#9CAAA4);font-size:15px;cursor:pointer }
    .sm-sheet details > div { display:flex;flex-direction:column;gap:12px;padding:4px 0 14px }
    .sm-grid4 { display:grid;grid-template-columns:repeat(4,1fr);gap:8px }
    .sm-grid4 select { padding:0 4px;font-size:15px }

    .sm-wiz { position:fixed;inset:0;z-index:100;background:var(--ground,#0C1211);display:flex;flex-direction:column;
      padding:calc(8px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom));gap:10px;overflow-y:auto }
    .sm-wiz-top { display:flex;align-items:center;justify-content:space-between }
    .sm-wiz-top b { font-size:16px }
    .sm-prompt { font-size:22px;font-weight:600;letter-spacing:-.015em;line-height:1.2 }
    .sm-hint { font-size:13px;color:var(--ink-3,#6A7873);line-height:1.4;margin-top:-4px }
    .sm-wave { position:relative;height:150px;background:var(--surface,#131B19);border-radius:8px;overflow:hidden;touch-action:none;user-select:none }
    .sm-wave canvas, .sm-wave svg { position:absolute;inset:0;width:100%;height:100% }
    .sm-band { position:absolute;top:0;bottom:0;background:rgba(224,145,63,.10);pointer-events:none }
    .sm-band.exist { background:rgba(156,170,164,.10);top:auto;height:14px;bottom:0;border-top:1px solid #4C635C }
    .sm-mark { position:absolute;top:0;bottom:0;width:2px;pointer-events:none }
    .sm-mark.s { background:var(--good,#5FA88F) }
    .sm-mark.e { background:var(--warn,#C9805E) }
    .sm-mark.p { background:var(--accent-hi,#F6C98A) }
    .sm-cursor { position:absolute;top:0;bottom:0;width:2px;background:var(--accent,#E0913F);pointer-events:none }
    .sm-cursor::before { content:'';position:absolute;top:0;left:-6px;border:6px solid transparent;border-top:9px solid var(--accent,#E0913F) }
    .sm-read { display:flex;justify-content:space-between;align-items:baseline }
    .sm-read b { font-size:26px;font-weight:600;font-variant-numeric:tabular-nums }
    .sm-read span { font-size:12px;color:var(--ink-3,#6A7873) }
    .sm-row2 { display:flex;gap:8px }
    .sm-row2 > * { flex:1 }
    .sm-chip { min-height:44px;border-radius:8px;border:1px solid var(--line,#26302E);background:var(--sunken,#0F1614);
      color:var(--ink-2,#9CAAA4);font-size:14px }
    .sm-chip.on { background:var(--accent,#E0913F);border-color:var(--accent,#E0913F);color:var(--ground,#0C1211);font-weight:700 }
    .sm-err { color:var(--warn,#C9805E);font-size:14px;min-height:1em }
    .sm-spacer { flex:1;min-height:4px }
  `;
  document.head.appendChild(style);
}

/**
 * @param {HTMLElement} el
 * @param {any} payload - GET /songs/<id> body + {params:{slug}} (same as song.js)
 * @returns {() => void} unmount
 */
export function mount(el, payload) {
  ensureStyle();
  const slug = payload.params.slug;
  const durationS = payload.recording.duration_s;
  const grid = computeGrid(payload.tempo, durationS);
  let sections = orderSections(payload.sections);
  let shift = clampShift(payload.shift ?? 0);
  let peaks = null;
  let shiftTimer = null;
  let closeOverlay = null; // whichever sheet / wizard is open
  const cleanups = [];

  const root = document.createElement('div');
  root.className = 'sm';
  root.innerHTML = `
    <div class="sm-top">
      <button class="sm-ico" data-back aria-label="Back">&#8249;</button>
      <div class="sm-ttl"><b>${escapeHtml(payload.title)}</b><span>${escapeHtml(payload.artist ?? '')}</span></div>
      <button class="sm-ico" data-more aria-label="Song settings">&#8943;</button>
    </div>
    <div class="sm-shift">
      <span class="lbl">Transpose</span>
      <button class="sm-ico" data-shift-minus aria-label="Down a semitone">&minus;</button>
      <span class="val mono" data-shift-val></span>
      <button class="sm-ico" data-shift-plus aria-label="Up a semitone">+</button>
      <span class="cap" data-shift-cap></span>
    </div>
    <div class="sm-head"><span class="lbl">Sections</span><button class="sm-add" data-add>+ Add section</button></div>
    <div data-list></div>
  `;
  el.appendChild(root);
  const $ = (sel, scope = root) => scope.querySelector(sel);

  // ---------------------------------------------------------------- transpose
  const shiftValEl = $('[data-shift-val]');
  const shiftCapEl = $('[data-shift-cap]');
  function renderShift() {
    shiftValEl.textContent = `${shift > 0 ? '+' : ''}${shift}`;
    shiftValEl.style.color = shift === 0 ? 'var(--good,#5FA88F)' : 'var(--accent,#E0913F)';
    shiftCapEl.textContent = playsInLabel(payload.recording.tuning, shift);
  }
  function bumpShift(d) {
    shift = clampShift(shift + d);
    renderShift();
    const setlist = payload.setlist ? payload.setlist.id : null;
    if (!setlist) return; // no setlist entry to hold an override: session-only, as on desktop
    clearTimeout(shiftTimer);
    shiftTimer = setTimeout(() => {
      put(`/setlists/${encodeURIComponent(setlist)}/my-overrides/${encodeURIComponent(slug)}`, { shift }).catch(() => {});
    }, 400);
  }
  $('[data-shift-minus]').addEventListener('click', () => bumpShift(-1));
  $('[data-shift-plus]').addEventListener('click', () => bumpShift(1));
  renderShift();

  $('[data-back]').addEventListener('click', () => { location.hash = '#/'; });

  // ---------------------------------------------------------------- the list
  const listEl = $('[data-list]');
  const practiceHref = (id) => `#/practice/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`;
  function renderList() {
    if (!sections.length) {
      listEl.innerHTML = '<div class="sm-empty">No sections yet. Tap <b>+ Add section</b> to mark the part you want to loop.</div>';
      return;
    }
    listEl.innerHTML = sections.map((s) => {
      const indent = (s.ancestors ? s.ancestors.length : 0) * 14;
      const bars = payload.tempo.bpm > 0 ? `bars ${barBeat(s.start_s, payload.tempo)}&ndash;${barBeat(s.end_s, payload.tempo)} · ` : '';
      return `
        <div class="sm-row" style="padding-left:${indent}px">
          <div class="sm-name"><b>${escapeHtml(s.name)}</b><span class="mono">${bars}${clock(s.start_s)}&ndash;${clock(s.end_s)}</span></div>
          <button class="sm-ghost" data-edit="${escapeHtml(s.id)}">Edit</button>
          <button class="sm-go" data-practice="${escapeHtml(s.id)}">&#9654; Practice</button>
        </div>`;
    }).join('');
  }
  listEl.addEventListener('click', (e) => {
    const p = e.target.closest('[data-practice]');
    if (p) { location.hash = practiceHref(p.dataset.practice); return; }
    const ed = e.target.closest('[data-edit]');
    if (ed) openEdit(ed.dataset.edit);
  });
  renderList();

  (payload.peaks_url ? get(payload.peaks_url) : Promise.reject(new Error('no audio yet')))
    .then((data) => { peaks = data; }).catch(() => { peaks = null; });

  // ---------------------------------------------------------------- sheets
  function closeAny() { if (closeOverlay) { const c = closeOverlay; closeOverlay = null; c(); } }
  function openSheet(html) {
    closeAny();
    const back = document.createElement('div');
    back.className = 'sm-back';
    back.innerHTML = `<div class="sm-sheet" role="dialog">${html}</div>`;
    back.addEventListener('click', (e) => { if (e.target === back) closeAny(); });
    document.body.appendChild(back);
    closeOverlay = () => back.remove();
    return back;
  }

  // song settings: history, and the destructive things, folded away
  $('[data-more]').addEventListener('click', () => {
    const sheet = openSheet(`
      <h3>Song settings</h3>
      <button class="sm-big alt" data-history>Practice history</button>
      <details><summary>Advanced</summary><div>
        <div class="sm-hint">Removes the song from your library and every setlist you own. Your practice history is kept.</div>
        <button class="sm-big danger" data-del-song ${payload.owned === false ? 'hidden' : ''}>Delete song&hellip;</button>
      </div></details>
      <button class="sm-big alt" data-close>Close</button>`);
    $('[data-history]', sheet).addEventListener('click', () => { closeAny(); location.hash = `#/progress/${encodeURIComponent(slug)}`; });
    $('[data-close]', sheet).addEventListener('click', closeAny);
    const delBtn = $('[data-del-song]', sheet);
    if (payload.owned === false) delBtn.remove();
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`Delete "${payload.title}"?\n\nIt leaves your song list and every setlist you own. Your practice history for it is kept.`)) return;
      try {
        const out = await withConfirm(
          (n) => (n === undefined
            ? del(`/songs/${encodeURIComponent(slug)}`)
            : del(`/songs/${encodeURIComponent(slug)}`, { confirm_affected: n })),
          { lead: `deleting "${payload.title}"`, confirmLabel: 'Yes, delete it' },
        );
        if (out.cancelled) return;
        closeAny();
        location.hash = '#/';
      } catch (err) {
        window.alert(`Could not delete "${payload.title}": ${err && err.message}`);
      }
    });
  });

  // ---------------------------------------------------------------- section writes
  /** A full replace of one of MY sections (same body song.js's patchSection sends). */
  async function saveSection(current, partial) {
    const body = {
      name: current.name, start_s: current.start_s, end_s: current.end_s, snapped: current.snapped,
      target_speed: current.target_speed, start_speed: current.start_speed, ladder_step: current.ladder_step,
      reps_to_advance: current.reps_to_advance, notes: current.notes,
      counts_toward_readiness: current.counts_toward_readiness,
      lead_in_beats: current.lead_in_beats, full_song: current.full_song, ...partial,
    };
    const res = await put(`/songs/${encodeURIComponent(slug)}/sections/${encodeURIComponent(current.id)}`, body);
    sections = orderSections(res.sections);
    renderList();
    return res;
  }

  function openEdit(id) {
    const sec = sections.find((s) => s.id === id);
    if (!sec) return;
    const sheet = openSheet(`
      <h3>Edit section</h3>
      <div><div class="lbl">Name</div><input class="sm-fld" data-f="name" value="${escapeHtml(sec.name)}"></div>
      <div class="sm-read"><b class="mono" style="font-size:16px">${fmtTime(sec.start_s)} &ndash; ${fmtTime(sec.end_s)}</b>
        <button class="sm-ghost" data-range>Change start / end</button></div>
      <button class="sm-big" data-go>&#9654; Practice this</button>
      <div class="sm-err" data-err></div>
      <details><summary>Advanced</summary><div>
        <div><div class="lbl">Practice ladder</div>
          <div class="sm-grid4" style="margin-top:6px">
            <div><div class="lbl">Start</div><select class="sm-fld" data-f="start_speed">${selectOptions(SPEED_OPTIONS, sec.start_speed ?? payload.practice.start_speed, (v) => `${v}%`)}</select></div>
            <div><div class="lbl">Target</div><select class="sm-fld" data-f="target_speed">${selectOptions(SPEED_OPTIONS, sec.target_speed, (v) => `${v}%`)}</select></div>
            <div><div class="lbl">Step</div><select class="sm-fld" data-f="ladder_step">${selectOptions(STEP_OPTIONS, sec.ladder_step ?? payload.practice.ladder_step, (v) => `${v}%`)}</select></div>
            <div><div class="lbl">Reps</div><select class="sm-fld" data-f="reps_to_advance">${selectOptions(REPS_OPTIONS, sec.reps_to_advance ?? payload.practice.reps_to_advance)}</select></div>
          </div></div>
        <div><div class="lbl">Notes</div><textarea class="sm-fld" data-f="notes">${escapeHtml(sec.notes ?? '')}</textarea></div>
        ${sec.full_song
          ? '<div class="sm-hint">The whole-song entry can&rsquo;t be deleted &mdash; change its start/end to trim a long intro or outro.</div>'
          : '<button class="sm-big danger" data-delete>Delete section&hellip;</button>'}
      </div></details>
      <button class="sm-big alt" data-close>Done</button>`);
    const errEl = $('[data-err]', sheet);
    const save = async (partial) => {
      errEl.textContent = '';
      try { await saveSection(sections.find((s) => s.id === id) ?? sec, partial); }
      catch (err) { errEl.textContent = `Could not save: ${(err && err.message) || 'unknown error'}`; }
    };
    const num = { start_speed: parseFloat, target_speed: parseFloat, ladder_step: parseFloat, reps_to_advance: (v) => parseInt(v, 10) };
    $('[data-f="name"]', sheet).addEventListener('change', (e) => { const v = e.target.value.trim(); if (v) save({ name: v }); });
    for (const [name, parse] of Object.entries(num)) {
      $(`[data-f="${name}"]`, sheet).addEventListener('change', (e) => { const v = parse(e.target.value); if (Number.isFinite(v)) save({ [name]: v }); });
    }
    $('[data-f="notes"]', sheet).addEventListener('change', (e) => save({ notes: e.target.value }));
    $('[data-go]', sheet).addEventListener('click', () => { closeAny(); location.hash = practiceHref(id); });
    $('[data-close]', sheet).addEventListener('click', closeAny);
    $('[data-range]', sheet).addEventListener('click', () => openWizard(sections.find((s) => s.id === id) ?? sec));
    $('[data-delete]', sheet)?.addEventListener('click', async () => {
      if (!window.confirm(`Delete "${sec.name}"? This cannot be undone.`)) return;
      try {
        const res = await del(`/songs/${encodeURIComponent(slug)}/sections/${encodeURIComponent(id)}`);
        sections = orderSections(res.sections);
        renderList();
        closeAny();
      } catch (err) { errEl.textContent = `Could not delete: ${(err && err.message) || 'unknown error'}`; }
    });
  }

  // ---------------------------------------------------------------- the wizard
  $('[data-add]').addEventListener('click', () => openWizard(null));

  /** @param {object | null} editing the section whose start/end is being changed, or null for a new one */
  function openWizard(editing) {
    closeAny();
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
    let name = editing ? editing.name : `Section ${sections.length}`;

    const wiz = document.createElement('div');
    wiz.className = 'sm-wiz sm';
    wiz.innerHTML = `
      <div class="sm-wiz-top"><button class="sm-ghost" data-cancel>Cancel</button><b data-stepno></b><span style="width:70px"></span></div>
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
        <div class="sm-row2"><button class="sm-chip" data-nudge="-1">&laquo; 1s</button><button class="sm-chip" data-nudge="-0.1">&lsaquo; 0.1</button>
          <button class="sm-chip" data-nudge="0.1">0.1 &rsaquo;</button><button class="sm-chip" data-nudge="1">1s &raquo;</button></div>
        <div class="sm-row2" style="margin-top:8px"><button class="sm-chip" data-zoom="out">Zoom &minus;</button><button class="sm-chip" data-zoom="in">Zoom +</button>
          ${hasTempo ? ['free', 'beat', 'bar'].map((m) => `<button class="sm-chip" data-snap="${m}">${m}</button>`).join('') : ''}</div>
      </div>
      <div class="sm-row2">
        <button class="sm-chip" data-listen>&#9654; Listen</button>
        ${[50, 75, 100].map((v) => `<button class="sm-chip" data-speed="${v}">${v}%</button>`).join('')}
      </div>
      <div data-s3 hidden>
        <div class="lbl">Name</div><input class="sm-fld" data-name value="${escapeHtml(name)}" style="margin-top:6px">
      </div>
      <div class="sm-err" data-err></div>
      <div class="sm-spacer"></div>
      <button class="sm-big" data-next></button>
      <button class="sm-big alt" data-back-step hidden>Back</button>`;
    document.body.appendChild(wiz);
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
        const { ctx } = sizeCanvas(canvas);
        ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
        drawGrid(ctx, v, grid);
      }
      drawWave(svg, slicePeaksToWindow(peaks, v.startS, v.endS, durationS), v, 0,
        { ...SONG_WAVE_OPTS, loudnessGainDb: payload.loudness_gain_db });
      const px = (t) => viewX(t, v);
      bandsEl.innerHTML = sections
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
        hint.textContent = 'Drag the waveform, or tap it, to put the orange line on the first note. Listen to check, then tap Start here.';
        next.textContent = 'Start here';
        next.disabled = false;
      } else if (step === 2) {
        prompt.textContent = 'Where does it end?';
        hint.textContent = 'Move the line to the last note you want in the loop. The green line is your start.';
        next.textContent = 'End here';
      } else {
        prompt.textContent = 'Name it and save';
        hint.textContent = 'Preview plays the section on a loop.';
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
          preRollS: 0, loop, slug, loudnessGainDb: payload.loudness_gain_db,
        });
        if (!playing) return;
        engine.setSpeedPct(speed);
        engine.setSemitones(shift);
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
    w('[data-cancel]').addEventListener('click', closeAny);
    w('[data-back-step]').addEventListener('click', () => {
      if (step === 3) { step = 2; cursor = endS; endS = null; }
      else if (step === 2) { step = 1; cursor = startS; startS = editing ? startS : null; }
      renderStep(); updateNext();
    });
    w('[data-name]').addEventListener('input', (e) => { name = e.target.value; });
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
        const same = sections.find((s) => (!editing || s.id !== editing.id)
          && Math.abs(s.start_s - startS) < 0.005 && Math.abs(s.end_s - endS) < 0.005);
        if (same) { errEl.textContent = `That is already a section: “${same.name}”.`; return; }
        w('[data-next]').disabled = true;
        try {
          if (editing) {
            await saveSection(editing, { name: label, start_s: startS, end_s: endS, snapped: snap });
          } else {
            const res = await put(`/songs/${encodeURIComponent(slug)}/sections/${newSectionKey()}`, {
              name: label, start_s: startS, end_s: endS, snapped: snap, target_speed: 100, counts_toward_readiness: true,
            });
            sections = orderSections(res.sections);
            renderList();
          }
          closeAny();
        } catch (err) {
          errEl.textContent = `Could not save: ${(err && err.message) || 'unknown error'}`;
          w('[data-next]').disabled = false;
        }
      }
    });

    const ro = new ResizeObserver(() => render());
    ro.observe(waveEl);
    closeOverlay = () => {
      stop();
      ro.disconnect();
      if (engine) { try { engine.destroy(); } catch { /* never fully built */ } engine = null; }
      wiz.remove();
    };
    renderStep(); updateNext();
  }

  return function unmount() {
    clearTimeout(shiftTimer);
    closeAny();
    for (const c of cleanups) c();
    root.remove();
  };
}
