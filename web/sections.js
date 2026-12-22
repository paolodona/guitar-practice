/**
 * sections.js (front end) — lane rendering, dragging, creation for the
 * section spans drawn under the waveform. D3's file; signatures fixed
 * here (D0).
 *
 * Not to be confused with src/woodshed/sections.py, the server-side pure
 * module this front end never re-implements: containment and lane
 * assignment are DERIVED SERVER-SIDE (woodshed.sections.assign_lanes /
 * .ancestors — invariant 2, "spans, not tiles": nothing about nesting is
 * stored) and arrive already computed on every section in GET
 * /api/song/<slug>'s `sections` array (`lane`: int, `ancestors`: ids
 * outermost-first — see server.py's _song). This module ONLY draws what
 * that payload says; a drag that changes start_s/end_s is committed with
 * ONE POST /api/section per gesture-end (never per mousemove), and the
 * response's `sections` array — re-validated and re-assigned server-side —
 * is the new ground truth to redraw from, not a locally-patched copy.
 *
 * POST /api/section body shape (server.py's _post_section): {song: slug,
 * id?, action?: "upsert"|"delete", name, start_s, end_s, snapped?, target_
 * speed?, ladder_step?, reps_to_advance?, notes?, patch?, counts_toward_
 * readiness?}. Only `song`+`start_s`+`end_s` are required for a create;
 * `id` omitted means "new section, server mints an id".
 *
 * CROSS-UNIT GAP, flagged rather than silently worked around: server.py's
 * `_post_section` replies with `{sections: [s.model_dump(...) for s in
 * song.sections]}` — the RAW Section models, with no `lane`/`ancestors`
 * merged in (only GET /api/song's `_song` handler computes and adds those
 * two keys). A caller that re-renders straight from a POST /api/section
 * response therefore hands `renderSections` sections with no `lane`. This
 * module degrades rather than throws (a missing `lane` is treated as `0`,
 * and `ancestors` as `[]`), but the honest fix is on the caller's side:
 * re-fetch GET /api/song/<slug> after a commit rather than trust the POST
 * response's `sections` array for redraw. Not this unit's file to fix —
 * reported as a blocker.
 *
 * DESIGN SOURCE: design/SongPage.dc.html's lane stack (two 44px rows,
 * children positioned with percentage left/width, `.sect` tiles 46px
 * tall). Variant colours and the two 5x28px bronze drag handles are lifted
 * from that artboard, not from the plan's summary table alone.
 */

import { viewX, positionAt, snapToGrid } from './timeline.js';

/** px per lane row (design/SongPage.dc.html: "two 44px rows"). */
const LANE_HEIGHT = 44;

/** px, the `.sect` tile's own height — 2px taller than the row it sits in,
 * on purpose (see the artboard: rows are 44px, `.sect{height:46px}`). */
const SECTION_HEIGHT = 46;

/** Smallest gap a drag or a create-gesture is allowed to leave between
 * start_s and end_s. Not in the plan; a defensive floor so a released
 * pointer that hasn't moved can never propose an inverted or zero-length
 * span (the server would refuse it anyway via Section's `_check_span`,
 * but there is no reason to round-trip a POST for that). */
const MIN_DURATION_S = 0.05;

/** Smallest on-screen drag, in CSS px, before a create-gesture counts as
 * a drag rather than a stray click on empty lane space. */
const MIN_CREATE_DRAG_PX = 4;

/** Clamp a source-seconds position to *view*'s own [startS, endS] --
 * unlike `positionAt`/`viewX` themselves (deliberately unclamped, see
 * timeline.js's module doc), a drag or create-gesture's RESULT becomes a
 * real start_s/end_s, which can never legitimately fall outside the file
 * it belongs to. Found live 2026-09-06: a pointer a few px past the
 * track's edge produced a section end_s past the recording's own
 * duration, refused server-side with no visible feedback. */
function clampToView(t, view) {
  return Math.min(view.endS, Math.max(view.startS, t));
}

/** The four lane-tile looks, hex-for-hex from design/SongPage.dc.html's
 * `.sect` variants ("Component details: ordinary #1B2422/#26302E;
 * container #1E2724/#3A4844; selected #2A2118/#E0913F ...; dragging
 * #161E1C with 1px dashed #5B6A64"). Where a value equals a token in
 * web/tokens.css that token is used instead of the bare hex, so a later
 * palette edit there still reaches this file; the two variants with no
 * matching token (container, dragging) are hex literals because that is
 * what the artboard actually specifies for them. */
const VARIANTS = {
  ordinary: { background: 'var(--raised)', border: '1px solid var(--line)' },
  container: { background: '#1E2724', border: '1px solid #3A4844' },
  selected: { background: 'var(--accent-tint)', border: '1px solid var(--accent)' },
  dragging: { background: '#161E1C', border: '1px dashed var(--ink-4)' },
};

/** source seconds -> percent of *view*'s width. A thin wrapper over
 * timeline.js's viewX so every left/width in this file goes through the
 * one shared mapping rather than re-deriving pixel math locally. */
function pct(sourceS, view) {
  return (viewX(sourceS, view) / view.widthPx) * 100;
}

/**
 * @typedef {Object} SectionView
 * @property {string} id
 * @property {string} name
 * @property {number} start_s
 * @property {number} end_s
 * @property {number} lane - 0-based, server-assigned; do not recompute
 * @property {string[]} ancestors - section ids, outermost first
 * @property {boolean} counts_toward_readiness
 * @property {boolean} [full_song] - the whole-song entry: reps count, but
 *   it is excluded from next/prev cycling (practice.js) and from the
 *   readiness bar (practice.py's song_readiness) -- see manifest.
 *   Section.full_song's docstring. Purely a caption cue in this file;
 *   the exclusions themselves live in the two places that actually do
 *   the excluding.
 */

/** What an empty lane strip says (docs/11 C): the gesture, and the button that does the same. */
export const EMPTY_LANES_HINT = 'Drag across the lanes, or use + Add section';

/**
 * Render *sectionsData* (the `sections` array from GET /api/song/<slug>)
 * into *laneRoot*. Each span is positioned with PERCENTAGE left/width
 * against *view* (source seconds -> percent of the lane stack's width),
 * per the plan's per-screen table — unlike the canvas-based waveform,
 * lanes are plain positioned DOM elements so drag handles can be real
 * elements with their own hit-testing.
 *
 * Selection is the CALLER's state, passed in as `options.selectedId`, and
 * this function only draws it — plus keeping its own copy between clicks so
 * a click repaints immediately rather than waiting for the caller's own
 * redraw to come back. A click reports the new id through
 * `options.onSelect`; nothing here touches the network.
 *
 * It used to be closure-local with no way in, which meant every redraw
 * triggered by a server round-trip (committing an inspector field, say)
 * visually deselected the tile even though `screens/song.js`'s own
 * `selectedId` was still perfectly correct — the tile you were editing
 * stopped looking selected and lost its drag handles mid-edit. Fixed
 * 2026-09-06 by widening the fifth parameter from a bare handlers bag to an
 * options bag: the caller already owned the state, so the right fix was to
 * let it say so, not to have it re-click its own tile after every redraw.
 * `grid` (Phase 1, G1) is passed straight through to `attachDragHandlers` —
 * see that function's doc for how it snaps a live drag. `{bars: [], beats:
 * []}` (an empty grid — no tempo, or a caller not yet passing one) means no
 * dragged boundary ever snaps, matching the pre-G1 behaviour exactly.
 * @param {HTMLElement} laneRoot
 * @param {SectionView[]} sectionsData
 * @param {import('./timeline.js').View} view
 * @param {import('./timeline.js').Grid} [grid]
 * @param {{selectedId?: string | null, onSelect?: (id: string) => void,
 *          onDragCommit?: (patch: object) => void,
 *          onRename?: (id: string) => void}} [options] - the caller's
 *   selection plus its callbacks. Named `handlers` internally for the
 *   callbacks it still mostly is.
 */
export function renderSections(laneRoot, sectionsData, view, grid = { bars: [], beats: [] }, handlers = {}) {
  // Children are positioned with `left`/`top` in absolute terms against
  // this element, so it needs to be a positioning context. Only set it
  // when nothing already has — a caller's own stylesheet (song.js's lane
  // stack wrapper, per the artboard, already declares position:relative)
  // should win over a default this module imposes as a fallback.
  if (!laneRoot.style.position) laneRoot.style.position = 'relative';

  // Found live 2026-09-06: laneRoot's own template hard-codes a 2-lane
  // height (song.js: "height:88px"), which was fine while nothing nested
  // deeper than a container + one child. A THIRD lane (a section nested
  // inside a section that is itself inside another) overflowed the fixed
  // box and visually overlapped the transport bar below it, rather than
  // pushing it down. Height now tracks the actual deepest lane in use --
  // at least 2 lanes' worth (the prior fixed default, so an empty or
  // shallow song doesn't shrink to a cramped single-row strip), growing
  // as real nesting demands more.
  const maxLane = sectionsData.reduce((m, s) => Math.max(m, s.lane ?? 0), 0);
  laneRoot.style.height = `${Math.max(2, maxLane + 1) * LANE_HEIGHT}px`;

  // The caller's selection, or nothing. Kept in a local so a click can
  // repaint at once; the caller's own value wins again on the next redraw.
  let selectedId = handlers.selectedId ?? null;
  /** @type {(() => void) | null} */
  let detachDrag = null;

  // Containment is READ from the payload's already-computed `ancestors`
  // list (membership only) — never recomputed from start_s/end_s. A
  // section with no descendants in `ancestors` is "ordinary"; one that
  // some other section's `ancestors` names is a "container".
  const isContainer = (id) =>
    sectionsData.some((other) => other.id !== id && (other.ancestors ?? []).includes(id));
  const childCount = (id) =>
    sectionsData.filter((other) => (other.ancestors ?? []).includes(id)).length;

  function variantOf(section) {
    if (section.id === selectedId) return 'selected';
    if (isContainer(section.id)) return 'container';
    return 'ordinary';
  }

  function buildTile(section) {
    const variant = variantOf(section);
    const look = VARIANTS[variant];

    const el = document.createElement('div');
    el.dataset.sectionId = section.id;
    el.style.position = 'absolute';
    el.style.left = `${pct(section.start_s, view)}%`;
    el.style.width = `${Math.max(0, pct(section.end_s, view) - pct(section.start_s, view))}%`;
    el.style.top = `${(section.lane ?? 0) * LANE_HEIGHT}px`;
    el.style.height = `${SECTION_HEIGHT}px`;
    el.style.borderRadius = '3px';
    el.style.display = 'flex';
    el.style.flexDirection = 'column';
    el.style.justifyContent = 'center';
    el.style.padding = '0 12px';
    // NOT overflow:hidden here, even though the name/caption need clipping
    // (see nm's own overflow/ellipsis below) -- the drag handles below are
    // deliberately positioned outside this element's own box
    // (left:-3px/right:-3px, per the artboard) and a parent overflow:hidden
    // clips a child positioned past its edge regardless of z-index. That
    // silently ate 3 of the handle's 5px on both sides, leaving only a
    // sliver anyone could actually grab -- found live 2026-09-06 as "the
    // start handle doesn't work" (the end handle was equally broken, just
    // less noticed). Text clipping now lives on nm/bt individually instead.
    el.style.cursor = 'pointer';
    el.style.background = look.background;
    el.style.border = look.border;

    const nameColor = variant === 'selected' ? 'var(--on-tint)' : '#C6D2CD';
    const captionColor = variant === 'selected' ? 'var(--on-tint-sub)' : 'var(--ink-4)';

    const nm = document.createElement('div');
    nm.className = 'sect__nm';
    nm.textContent = section.name;
    nm.style.cssText =
      `font-size:13px;font-weight:500;color:${nameColor};white-space:nowrap;` +
      'overflow:hidden;text-overflow:ellipsis';

    const bt = document.createElement('div');
    bt.className = 'sect__bt';
    const duration = section.end_s - section.start_s;
    // No bar/beat grid is reachable from this module in this phase
    // (timeline.js's Grid is populated in Phase 1; Phase 0 callers pass
    // an empty one) — the honest caption is source seconds, not a bar
    // number this file has no way to compute correctly.
    let caption = `${section.start_s.toFixed(1)}s · ${duration.toFixed(1)}s`;
    if (section.full_song) caption += ' · FULL SONG';
    else if (variant === 'container') caption += ` · CONTAINS ${childCount(section.id)}`;
    bt.textContent = caption;
    bt.style.cssText =
      "font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace;" +
      `font-size:10.5px;color:${captionColor};margin-top:2px;white-space:nowrap;` +
      'overflow:hidden;text-overflow:ellipsis';

    el.append(nm, bt);

    // A click anywhere on the tile selects it; stopPropagation keeps it
    // from also being read by attachCreateHandler's laneRoot listener as
    // "empty space" (which would otherwise start a create-drag on top of
    // an existing section).
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      select(section.id);
    });
    // Double-click the name to rename: the caller's own edit form, which already has a Name
    // field (docs/11 A, one dialog everywhere -- this used to be a window.prompt). Selecting
    // first keeps the tile and the form in step; the caller focuses the field.
    nm.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      select(section.id);
      handlers.onRename?.(section.id);
    });

    return el;
  }

  function paint() {
    if (detachDrag) {
      detachDrag();
      detachDrag = null;
    }
    laneRoot.innerHTML = '';
    for (const section of sectionsData) {
      // Found live 2026-09-11, Paolo: zooming/panning the waveform sent
      // section tiles "off the screen" -- root cause was pct()'s left/width
      // being computed from view() with NO clamping (viewX is deliberately
      // unclamped, see timeline.js's own module doc), same as every other
      // view-relative mark in this app, but laneRoot (unlike wave-host) had
      // no `overflow:hidden` to clip the overflow visually -- a section
      // entirely outside the current (possibly zoomed) view still got a
      // real left/width percentage, sometimes placing it hundreds of
      // percent off to one side, where it spilled over whatever UI happened
      // to sit there (the inspector panel, in the reported screenshot)
      // instead of just being invisible. laneRoot now has overflow:hidden
      // (song.js's own template) for the partially-visible case; a section
      // with NO overlap with the view at all is skipped outright here,
      // mirroring the same skip-when-off-view pattern drawGrid's
      // marksAreLegibleAt/drawVerticalLine and song.js's own renderPatchLane
      // dot-culling already use -- there is nothing useful to hit-test in a
      // tile nobody can see.
      if (section.end_s <= view.startS || section.start_s >= view.endS) continue;
      const el = buildTile(section);
      laneRoot.appendChild(el);
      if (section.id === selectedId) {
        detachDrag = attachDragHandlers(el, section, view, grid, handlers);
      }
    }
    // docs/11 C: an empty lane strip says its gesture out loud instead of
    // leaving it to a crosshair cursor nobody notices. pointer-events:none,
    // so the press still lands on laneRoot itself, which is what
    // attachCreateHandler's own `target !== laneRoot` guard looks for.
    if (!sectionsData.length) {
      const hint = document.createElement('div');
      hint.dataset.lanesHint = '';
      hint.textContent = EMPTY_LANES_HINT;
      hint.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;'
        + 'pointer-events:none;font-size:13px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      laneRoot.appendChild(hint);
    }
  }

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    handlers.onSelect?.(id);
    paint();
  }

  paint();
}

/**
 * Attach move/resize drag handles to one already-rendered section element
 * (design system: handles appear only on the selected span, two 5x28px
 * bronze grips at left:-3px/right:-3px). Tracks the drag locally and calls
 * handlers.onDragCommit ONCE, on drag end, with a partial section body
 * (at minimum {id, start_s, end_s}) suitable for POST /api/section —
 * never on every mousemove/pointermove.
 *
 * *sectionEl* is assumed to be a direct child of the lane track (the
 * element pixel math is measured against, via `sectionEl.parentElement`)
 * — true of every tile `renderSections` builds, and the assumption a
 * caller attaching this to some other element structure must preserve.
 * Not fixed explicitly by D0's contract; documented here since getting it
 * wrong fails silently (wrong pixel origin, not a thrown error).
 *
 * `grid` (Phase 1, G1): while `section.snapped` is `'beat'` or `'bar'`, the
 * dragged edge snaps LIVE to the nearest mark in `grid.beats`/`grid.bars`
 * (via timeline.js's `snapToGrid`, the same tolerance `woodshed.sections.
 * snap` uses server-side) — a network round trip per pointermove is not an
 * option, so this mirrors the algorithm rather than calling out to it.
 * `section.snapped === 'free'` (or an empty grid — no tempo yet) never
 * snaps, unchanged from before this parameter existed. The commit at drag
 * end now sends `snapped: section.snapped` (this section's OWN, already-
 * chosen mode) rather than the hardcoded `'free'` a pre-G1 drag always
 * wrote — a beat-snapped section stays recorded as beat-snapped after
 * being dragged, which is the whole point of `docs/02-data-model.md`'s "a
 * section records HOW its boundary was placed".
 *
 * `handlers.restyleOnDrag` (default true) toggles the `ordinary`/`container`/
 * `selected`/`dragging` background+border swap this function otherwise
 * applies to *sectionEl* itself (`setDraggingLook`, below). That swap is
 * right for a lane tile (renderSections' own `buildTile` gave it one of
 * those four looks in the first place, so restoring "selected" on drag-end
 * is just putting it back). song.js's waveform overlay (`selectionBox`)
 * reuses this same function against a DIFFERENT element that owns its OWN
 * permanent, deliberately translucent style (`background:rgba(224,145,63,
 * .10)`, so the waveform underneath stays visible) — restyling it "back to
 * selected" on drag-end does not restore that, it overwrites it with
 * `VARIANTS.selected`'s OPAQUE `--accent-tint` fill, permanently, since nothing
 * else ever sets selectionBox's background again after the initial render.
 * **Found live 2026-09-11**: editing (dragging) a section's boundary left
 * the waveform completely hidden behind a solid orange box from then on —
 * root cause was exactly that clobbered inline style. `restyleOnDrag: false`
 * (song.js's own renderWaveDrag call) skips `setDraggingLook` entirely, so a
 * caller with its own persistent look for *sectionEl* is never overwritten.
 * @param {HTMLElement} sectionEl
 * @param {SectionView & {snapped: string}} section
 * @param {import('./timeline.js').View} view
 * @param {import('./timeline.js').Grid} [grid]
 * @param {{onDragCommit?: (patch: object) => void, restyleOnDrag?: boolean}} [handlers]
 * @returns {() => void} detach
 */
export function attachDragHandlers(sectionEl, section, view, grid = { bars: [], beats: [] }, handlers = {}) {
  const restyleOnDrag = handlers.restyleOnDrag ?? true;
  const track = sectionEl.parentElement;

  const makeHandle = (side) => {
    const h = document.createElement('div');
    h.className = `sect__handle sect__handle--${side}`;
    // FOUND LIVE 2026-09-06, and it's the real bug behind "only one handle,
    // only the end one moves": `side` is 'start'/'end', not a CSS physical
    // property -- `start:-3px`/`end:-3px` are not valid CSS and the browser
    // silently drops them, so NEITHER handle ever got a left/right position.
    // Both absolutely-positioned handles collapsed onto the same default
    // spot, and since endHandle is appended after startHandle it painted on
    // top and ate every pointerdown regardless of where you clicked. The
    // earlier overflow:hidden fix was real but could not have been
    // sufficient on its own -- there was nothing correctly positioned yet
    // for it to have been clipping.
    const edge = side === 'start' ? 'left' : 'right';
    h.style.cssText =
      'position:absolute;top:9px;width:5px;height:28px;border-radius:2px;' +
      `background:var(--accent);cursor:ew-resize;${edge}:-3px`;
    return h;
  };
  const startHandle = makeHandle('start');
  const endHandle = makeHandle('end');
  sectionEl.append(startHandle, endHandle);

  // Live drag state, independent of `section`'s own fields so the source
  // object handed in never gets mutated mid-gesture.
  const live = { start_s: section.start_s, end_s: section.end_s };

  function applyLivePosition() {
    const left = pct(live.start_s, view);
    sectionEl.style.left = `${left}%`;
    sectionEl.style.width = `${Math.max(0, pct(live.end_s, view) - left)}%`;
  }

  function setDraggingLook(dragging) {
    if (!restyleOnDrag) return; // caller owns sectionEl's look — see this function's own doc
    const look = dragging ? VARIANTS.dragging : VARIANTS.selected;
    sectionEl.style.background = look.background;
    sectionEl.style.border = look.border;
  }

  function beginDrag(side) {
    return (downEvt) => {
      downEvt.stopPropagation();
      downEvt.preventDefault();
      const trackRect = track.getBoundingClientRect();
      downEvt.target.setPointerCapture?.(downEvt.pointerId);
      setDraggingLook(true);

      const onMove = (moveEvt) => {
        const pixelX = moveEvt.clientX - trackRect.left;
        // Found live 2026-09-06: positionAt() is a pure, unclamped linear
        // map (deliberately -- see timeline.js's own module doc, viewX's
        // "the caller decides whether to skip it" trap), but a drag handle
        // is not a mark being drawn: it becomes start_s/end_s, and a
        // pointer that drifts even a few px past the track's right edge
        // produced an end_s past the file's own duration, refused by
        // sections.validate's bounds check (400, "falls outside the
        // song's duration") with no visible feedback beyond a console
        // error. Clamping to the view's own [startS, endS] here is the
        // fix: a drag can reach the file's true edges, never past them.
        let t = clampToView(positionAt(pixelX, view), view);
        if (section.snapped === 'beat' || section.snapped === 'bar') {
          const marks = section.snapped === 'bar' ? grid.bars : grid.beats;
          t = snapToGrid(t, marks, section.snapped);
        }
        if (side === 'start') {
          live.start_s = Math.min(t, live.end_s - MIN_DURATION_S);
        } else {
          live.end_s = Math.max(t, live.start_s + MIN_DURATION_S);
        }
        applyLivePosition();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        setDraggingLook(false);
        // Full section spread (see renderSections' rename handler for why):
        // an edge-only patch must not silently drop name/target_speed/etc.
        handlers.onDragCommit?.({
          ...section,
          start_s: live.start_s,
          end_s: live.end_s,
          snapped: section.snapped,
        });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
    };
  }

  startHandle.addEventListener('pointerdown', beginDrag('start'));
  endHandle.addEventListener('pointerdown', beginDrag('end'));

  return () => {
    startHandle.remove();
    endHandle.remove();
  };
}

/**
 * Begin a click-drag-to-create gesture on empty space within *laneRoot*
 * (not on an existing section), ending in one handlers.onCreateCommit call
 * with a fresh section body (no `id` — the server mints one) suitable for
 * POST /api/section with action "upsert".
 *
 * **Found live 2026-09-06**: nothing marked the empty lane strip as an
 * active drop zone — same cursor as everywhere else, no visual difference
 * from dead space, so there was no way to tell "drag here" from "this is
 * just a gap". `laneRoot` now gets `cursor: crosshair` for as long as this
 * handler is attached (a section tile's own `cursor: pointer`, set in
 * `buildTile`, wins over this by CSS specificity — an inline style on a
 * more specific element beats one inherited from its parent) plus a faint
 * tint on pointerenter/leave, the same accent colour family the
 * design system already uses for a hover state elsewhere.
 * @param {HTMLElement} laneRoot
 * @param {import('./timeline.js').View} view
 * @param {{onCreateCommit?: (body: object) => void}} [handlers]
 * @returns {() => void} detach
 */
export function attachCreateHandler(laneRoot, view, handlers = {}) {
  laneRoot.style.cursor = 'crosshair';
  const onEnter = () => { laneRoot.style.background = 'rgba(224,145,63,.05)'; };
  const onLeave = () => { laneRoot.style.background = ''; };
  laneRoot.addEventListener('pointerenter', onEnter);
  laneRoot.addEventListener('pointerleave', onLeave);

  const onDown = (downEvt) => {
    // renderSections' tiles call stopPropagation on their own pointerdown,
    // so this only ever fires for a press that started on bare lane
    // space; the target check is a second, cheap guard against the same
    // thing in case a caller mounts sections some other way.
    if (downEvt.target !== laneRoot) return;
    if (downEvt.button !== 0) return;
    downEvt.preventDefault();

    const rect = laneRoot.getBoundingClientRect();
    const anchorX = downEvt.clientX - rect.left;
    const row = Math.max(0, Math.floor((downEvt.clientY - rect.top) / LANE_HEIGHT));

    const ghost = document.createElement('div');
    ghost.style.cssText =
      `position:absolute;top:${row * LANE_HEIGHT}px;height:${SECTION_HEIGHT}px;` +
      'border-radius:3px;pointer-events:none;' +
      `background:${VARIANTS.dragging.background};border:${VARIANTS.dragging.border}`;
    ghost.style.left = `${anchorX}px`;
    ghost.style.width = '0px';
    laneRoot.appendChild(ghost);
    laneRoot.setPointerCapture?.(downEvt.pointerId);

    const onMove = (moveEvt) => {
      const x = moveEvt.clientX - rect.left;
      ghost.style.left = `${Math.min(anchorX, x)}px`;
      ghost.style.width = `${Math.abs(x - anchorX)}px`;
    };
    const onUp = (upEvt) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      ghost.remove();

      const x = upEvt.clientX - rect.left;
      if (Math.abs(x - anchorX) < MIN_CREATE_DRAG_PX) return; // a click, not a drag

      // Same clamp, same reason as attachDragHandlers' onMove above -- a
      // create-drag that ends past the track's edge must not produce a
      // span past the file's own duration.
      const a = clampToView(positionAt(Math.min(anchorX, x), view), view);
      const b = clampToView(positionAt(Math.max(anchorX, x), view), view);
      if (b - a < MIN_DURATION_S) return;

      handlers.onCreateCommit?.({
        name: 'New section',
        start_s: a,
        end_s: b,
        snapped: 'free',
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  };

  laneRoot.addEventListener('pointerdown', onDown);
  return () => {
    laneRoot.removeEventListener('pointerdown', onDown);
    laneRoot.removeEventListener('pointerenter', onEnter);
    laneRoot.removeEventListener('pointerleave', onLeave);
    laneRoot.style.cursor = '';
    laneRoot.style.background = '';
  };
}
