/**
 * screens/dashboard.js — the setlist dashboard: Next up and the song list. Phase 1, F2.
 *
 * docs/11 E ("Dashboard as a list"): ONE layout for every width, built from the phone dashboard
 * and the shared components in web/ui.css -- a top bar with the app name and a ⋯ menu (Share or
 * People, Capture and Devices behind their capability, the signed-in name, Sign out, Delete this
 * setlist for the owner), the setlist pills scrolling sideways, a summary line, Next up as one
 * card, and the songs as rows. A song nobody has practised yet says "Not started" instead of an
 * empty 0% bar. A wide screen adds the column labels, the drag grip and the Sections and Full
 * song cells; every cell has its own class and grid area in web/css/dashboard.css, so nothing
 * there selects by position and nothing is overridden. The old design artboard's 9-column fixed
 * grid, side tiles and injected <style> are gone.
 *
 * HOSTED (docs/09 task 2.9): setlists are addressed by ID, not slug, and the payload
 * below is the server's, one GET /setlists/{id}/dashboard computed from MY sections and reps
 * (routers/dashboard.py). The browser composes nothing. `row.slug` is the SONG ID (the field name the screens share) and
 * `row.entry_id` the setlist entry the order is written in. A member sees the setlist
 * but cannot reorder or add songs (owner-only, `payload.role`); owner writes carry the
 * setlist's `expected_version`. Capture links exist only when `capabilities().capture`.
 *
 * mount(el, payload) — app.js's contract 1. `payload` is assembled by
 * app.js's `#/` route (not the raw body of either endpoint alone):
 *
 * {
 *   setlists: Array<{slug, name, tuning, date, song_count}>,  // GET /api/setlists
 *   currentSetlist: string | null,       // the slug app.js resolved to load below
 *   ...                                  // GET /api/setlist/<currentSetlist>'s body,
 *                                        // spread in directly (slug, name, tuning,
 *                                        // date, venue, weeks_to_gig, song_count,
 *                                        // songs_at_target, needs_audio_count,
 *                                        // total_duration_s, next_up, rows) —
 *                                        // see server.py's _setlist.
 *   params: {},
 * }
 *
 * Three scope decisions:
 *
 * 1. Switching setlists (the pills in the top bar) does NOT change
 *    location.hash — there is only one dashboard route (`#/`) and the
 *    "current setlist" is a per-viewer preference, not a navigable page.
 *    A click remembers the choice in localStorage (read back by app.js's
 *    loadPayload on the next visit) and this module re-fetches
 *    GET /api/setlist/<slug> + re-renders itself directly, bypassing the
 *    router entirely — the same reason practice.js keeps its own local
 *    ladder state rather than reaching into app.js for it.
 * 2. The footer's two counts are honest about what this payload actually
 *    knows: "N SONGS IN THIS SETLIST" (this setlist's own row count) and
 *    "M SETLISTS" (the length of the /api/setlists list already fetched).
 *    The artboard's "34 SONGS" library-wide total and "17 MORE IN THIS
 *    SET" pagination both need data no endpoint in this phase provides
 *    (a repo-wide song scan; a capped/paginated row list) — inventing
 *    either would be a number nothing on disk backs. Every row renders
 *    instead of a fixed page size, which is the honest behaviour for a
 *    setlist this phase has no reason to believe is unbounded.
 * 3. No setlist on disk yet: `setlists` is `[]` and there is no
 *    `currentSetlist` to have fetched a dashboard payload for. Renders a
 *    "create your first setlist" form (`POST /api/setlist`) rather than a
 *    blank screen or a fabricated row. The same top bar and ⋯ menu stay
 *    on that screen, so Devices (pair the first pedal, or import a local
 *    library) and Sign out are reachable before any setlist exists.
 *
 * 4. (post-Phase-1) Creating a setlist is a real, small inline form --
 *    `POST /api/setlist` -- rather than requiring a terminal.
 *
 * 4b. (Phase 1.5, T1) "Add song" is a real file-binding form, not the old
 *    title-only text field that only ever produced a `needs_audio`
 *    placeholder row: a file picker, title/artist, and the tuning
 *    dropdown (Group O's `AddSong.dc.html`), `POST`ed as `multipart/form-
 *    data` to `/api/song/upload` (the server's own `bind_song_file` --
 *    the same function `cmd_add` calls -- reads the duration and writes
 *    `songs/<slug>/audio/<file>` + `song.yaml` for real). A second call,
 *    `POST /api/setlist/<slug>/songs`, adds the freshly-bound slug to
 *    THIS setlist -- the same second step the old form always made,
 *    kept as two calls rather than folding setlist-membership into the
 *    upload endpoint's own contract.
 *
 * 5. (Phase 1.5; hosted: only with `capabilities().capture`, and since docs/11 E in the ⋯
 *    menu) A `#/capture` link is present in BOTH render paths (a real setlist, and the empty "create your first one" state) —
 *    not conditional on `needs_audio_count`, unlike the existing "Needs
 *    audio" stat card's own link to the same route. Found live: capturing
 *    was only reachable through that one card, so a setlist with nothing
 *    needing audio yet (including a brand-new, empty one) had no door to
 *    it at all — and recording ahead of creating any song entries at all
 *    (capture first, name and bind segments after) is a real workflow this
 *    screen must not block.
 */
import {
  get, post, postForm, put, patch, del, setCurrentSetlist, capabilities, getSession, signOut,
} from '../app.js';
import {
  withAffected, confirmOnce, dialogModel, alertDialog, peopleWord,
} from '../confirm.js';
import { attachAudio, attachErrorText, chooseAudioFile } from '../attach-audio.js';
import { onSetlistChanged, onReconnect } from '../live.js';
import { noticeView, seenVersionFor, withoutUnseen, liveAction } from '../changed-notice.js';
import { KNOWN_TUNINGS } from '../tuning.js';
import { TOOLS } from '../tools.js';
import { escapeHtml, relativeLabel } from '../ui.js';


/** Seconds as "1h 32m" (or "45m" under an hour) -- the footer's playing-time
 * figure, summed server-side over this setlist's bound songs only. */
export function playingTimeLabel(totalSeconds) {
  const minutes = Math.round((totalSeconds ?? 0) / 60);
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

/** The way to #/devices (docs/11 A), drawn inside the ⋯ menu (docs/11 E). A full menu entry
 * only when this browser already has a device (`capabilities().devices`: an agent online, or
 * Web MIDI permitted) -- for everyone else it is noise. The route stays routable either way (it
 * is how the FIRST device gets paired), so without the capability it is a small, muted entry
 * beside Sign out. One element, one `data-devices-link`, in either form; css/dashboard.css
 * styles both as menu entries. */
export function devicesLinkHtml(primary) {
  return primary
    ? '<a href="#/devices" class="pill" data-devices-link>Devices</a>'
    : '<a href="#/devices" class="link-btn d-devices-small" data-devices-link>Devices</a>';
}

/** What a member sees where the owner's add-song form would be. The owner's name comes from
 * the `/setlists` row (`owner.display_name`). */
export function ownerOnlyText(row) {
  const name = row && row.owner && row.owner.display_name;
  return `Only ${name || 'the owner'} can add songs to this setlist.`;
}

/** The owner's per-row "take it out of this setlist" control (task 3.6): hover-only like the
 * drag grip on a wide screen, and wired by `wireRemoveEntry` through the confirm dialog. */
function removeButtonHtml(canEdit) {
  return canEdit
    ? '<span class="rm" data-remove role="button" tabindex="0" title="Remove from this setlist" aria-label="Remove from this setlist">&#10005;</span>'
    : '';
}

function gripHtml(canEdit) {
  return canEdit
    ? '<span class="d-grip grip" draggable="true" data-grip title="Drag to reorder" aria-hidden="true">&#8942;&#8942;</span>'
    : '';
}

/**
 * What one song row shows (docs/11 E), as data -- `rowHtml` draws it.
 *
 *  * `no-audio`: no recording yet, so nothing to open and nothing measured.
 *  * `not-started`: a recording, but this user has never played any of it: "Not started" rather
 *    than an empty 0% bar, which reads as "tried and failed".
 *  * `progress`: the gig-ready bar (`woodshed.gig`: sections and full runs).
 */
export function rowView(row, runsTarget = 20) {
  if (row.needs_audio) return { kind: 'no-audio' };
  const atTarget = row.section_count > 0 && row.sections_under_target === 0;
  const never = row.freshness === 'never_played';
  return {
    kind: never ? 'not-started' : 'progress',
    pct: Math.round((row.progress ?? 0) * 100),
    sectionsHtml: row.section_count === 0
      ? '&mdash;'
      : `${row.section_count} &middot; <span class="${atTarget ? 'd-good' : 'd-dim'}">${
        atTarget ? 'all at target' : `${row.sections_under_target} under target`}</span>`,
    runsText: `${row.runs ?? 0}/${runsTarget}`,
    lastRun: relativeLabel(row.last_run) ?? (never ? 'never' : 'never run'),
    quiet: row.freshness === 'quiet',
    shiftText: row.shift > 0 ? `+${row.shift}` : String(row.shift ?? 0),
    shiftZero: !row.shift,
  };
}

/** One song row: the same markup on every width (docs/11 E). Each cell has its own class and
 * grid area in css/dashboard.css; a phone shows number, title, transpose, the bar and last
 * practised, a wide screen adds the grip, Sections and Full song. The FIRST child is always the
 * number (`renumberRows` rewrites it during a drag). */
export function rowHtml(row, number, canEdit, runsTarget = 20) {
  const view = rowView(row, runsTarget);
  const ids = `data-song="${escapeHtml(row.slug)}" data-entry="${escapeHtml(row.entry_id ?? '')}"`;
  if (view.kind === 'no-audio') {
    return `
      <div class="row d-row d-row--na" ${ids}>
        <span class="d-num">${number}</span>
        ${gripHtml(canEdit)}
        <span class="d-main"><span class="d-title">${escapeHtml(row.title)}</span><span class="d-artist">${
          escapeHtml(row.artist ?? '')}</span></span>
        <span class="d-speed"><span class="ui-badge">No recording yet</span>${canEdit
          ? `<button type="button" class="ui-btn d-upload" data-attach aria-label="Upload a recording of ${escapeHtml(row.title)}">Upload</button>` : ''}</span>
        <span class="d-end">${removeButtonHtml(canEdit)}</span>
      </div>`;
  }
  const speed = view.kind === 'not-started'
    ? '<span class="d-not-started">Not started</span>'
    : `<span class="d-track"><span class="d-fill${view.pct >= 100 ? ' d-fill--done' : ''}" style="width:${Math.min(100, view.pct)}%"></span></span><span class="d-pct">${view.pct}%</span>`;
  return `
    <a class="row d-row" draggable="false" ${ids} data-fresh="${escapeHtml(row.freshness ?? '')}" href="#/song/${encodeURIComponent(row.slug)}">
      <span class="d-num">${number}</span>
      ${gripHtml(canEdit)}
      <span class="d-main"><span class="d-title">${escapeHtml(row.title)}</span><span class="d-artist">${escapeHtml(row.artist ?? '')}</span></span>
      <span class="d-speed" title="Gig ready">${speed}</span>
      <span class="d-sections">${view.sectionsHtml}</span>
      <span class="d-practised" title="Last full run"><span class="d-runs-inline">${view.runsText} &middot; </span>${view.lastRun}${
        view.quiet ? ' <span class="ui-badge d-rusty" title="No full run in 3 weeks">gone quiet</span>' : ''}</span>
      <span class="d-shift${view.shiftZero ? ' d-shift--zero' : ''}" title="Transpose">${view.shiftText}</span>
      <span class="d-full" title="Full runs">${view.runsText}</span>
      <span class="d-end">${removeButtonHtml(canEdit)}<svg class="d-chev" width="7" height="12" viewBox="0 0 7 12" fill="none" aria-hidden="true"><path d="M1 1l5 5-5 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>
    </a>`;
}

/** The column labels over the rows: a wide screen only (a phone's rows explain themselves). */
function headHtml() {
  return `
      <div class="d-row d-head" aria-hidden="true">
        <div class="ui-lbl d-num">#</div>
        <div class="ui-lbl d-main">Song</div>
        <div class="ui-lbl d-speed">Gig ready</div>
        <div class="ui-lbl d-sections">Sections</div>
        <div class="ui-lbl d-practised">Last run</div>
        <div class="ui-lbl d-shift">Transpose</div>
        <div class="ui-lbl d-full">Runs</div>
      </div>`;
}

/** Beside the title: the neck's four pages (web/tools.js). */
const TOOL_LINKS = `<nav class="d-logo-other" aria-label="Tools">${TOOLS.map(([page, name]) => `<a href="#/${page}">${name}</a>`).join('')}</nav>`;

/** The ⋯ menu's entries (docs/11 E): one menu on every width. */
export function menuHtml({ canEdit, currentSetlist, memberCount, captureEnabled, devicesEnabled, user }) {
  const people = `${canEdit ? 'Share' : 'People'}${memberCount > 1 ? ` &middot; ${memberCount}` : ''}`;
  return `
          <a class="ui-menu-item" data-share href="#/share/${encodeURIComponent(currentSetlist)}">${people}</a>
          ${captureEnabled ? '<a class="ui-menu-item" href="#/capture">Capture audio</a>' : ''}
          ${devicesEnabled ? devicesLinkHtml(true) : ''}
          <div class="ui-menu-sep"></div>
          ${user ? `<div class="d-menu-user" data-user title="Signed in">Signed in as ${escapeHtml(user.display_name || user.email || '')}</div>` : ''}
          ${devicesEnabled ? '' : devicesLinkHtml(false)}
          <button type="button" class="ui-menu-item" data-sign-out>Sign out</button>
          ${canEdit ? `<div class="ui-menu-sep"></div>
          <button type="button" class="ui-menu-item ui-menu-item--danger" data-delete-setlist>Delete this setlist</button>` : ''}`;
}

/** The ⋯ menu with no setlist yet: Devices and Sign out, nothing that needs a setlist. */
export function emptyMenuHtml({ captureEnabled, devicesEnabled, user }) {
  return `
          ${captureEnabled ? '<a class="ui-menu-item" href="#/capture">Capture audio</a>' : ''}
          ${devicesEnabled ? devicesLinkHtml(true) : ''}
          <div class="ui-menu-sep"></div>
          ${user ? `<div class="d-menu-user" data-user title="Signed in">Signed in as ${escapeHtml(user.display_name || user.email || '')}</div>` : ''}
          ${devicesEnabled ? '' : devicesLinkHtml(false)}
          <button type="button" class="ui-menu-item" data-sign-out>Sign out</button>`;
}

/** The dashboard top bar: app name, the neck's pages, and the ⋯ menu. */
function dashBarHtml(menuInner) {
  return `
      <header class="ui-bar d-bar">
        <div class="mono d-logo">PRACTICE</div>${TOOL_LINKS}
        <div class="ui-menu-wrap">
          <button type="button" class="ui-more" data-menu aria-label="Menu" aria-haspopup="true" aria-expanded="false">&#8943;</button>
          <div class="ui-menu d-menu" data-menu-list hidden>${menuInner}
          </div>
        </div>
      </header>`;
}

/** The line under the pills. Weeks to the gig and how ready are the gig card's to say. */
export function summaryText(p) {
  const parts = [];
  if (p.tuning) parts.push(p.tuning);
  parts.push(`${p.song_count} song${p.song_count === 1 ? '' : 's'}`);
  if (p.needs_audio_count > 0) parts.push(`${p.needs_audio_count} with no recording yet`);
  return parts.join(' \u00b7 ');
}


/**
 * Drag a row's grip to change the setlist's running order (Paolo's ask,
 * 2026-09-06). Native HTML5 drag-and-drop, no library: this repo has no
 * bundler and no framework (CLAUDE.md, "vanilla ES modules"), and a
 * vertical list of a couple of dozen rows is exactly the case the native
 * API handles without help.
 *
 * Only the grip is draggable; the row anchor has `draggable="false"` so a
 * drag can never turn into "drag this link somewhere". The rows are moved
 * in the DOM as you go, so the list you see IS the order being proposed,
 * and the commit reads it straight back off the DOM.
 *
 * `setlist.reorder` server-side refuses anything that is not a permutation
 * of what is already in the file, so the worst a mis-drag can do is fail —
 * and a failure re-fetches, putting the screen back to whatever the file
 * actually says rather than leaving a lie on screen.
 */
function wireReorder(el, setlists, currentSetlist, canEdit) {
  const rowsHost = el.querySelector('[data-rows]');
  if (!rowsHost || !currentSetlist || !canEdit) return;
  let dragging = null;
  let orderBeforeDrag = null;

  const currentOrder = () =>
    [...rowsHost.querySelectorAll('[data-song]')].map((row) => row.dataset.song);

  for (const grip of rowsHost.querySelectorAll('[data-grip]')) {
    // The grip lives inside the row's anchor; a click on it must not
    // navigate to the song.
    grip.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
    grip.addEventListener('dragstart', (e) => {
      dragging = grip.closest('[data-song]');
      orderBeforeDrag = currentOrder();
      dragging.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      // Firefox needs *something* set or the drag never starts.
      e.dataTransfer.setData('text/plain', dragging.dataset.song);
    });
    grip.addEventListener('dragend', (e) => {
      if (dragging) dragging.classList.remove('dragging');
      for (const row of rowsHost.querySelectorAll('[data-song]')) {
        row.classList.remove('dropping');
      }
      dragging = null;
      // FOUND BY REVIEW 2026-09-07: dragend fires for an ABANDONED drag
      // too (Escape, or a drop outside the list), and the rows have
      // already been reparented by dragover -- so a cancelled reorder
      // saved itself. `dropEffect === 'none'` is the browser saying the
      // drag was not accepted anywhere; put the list back and write
      // nothing.
      const before = orderBeforeDrag;
      orderBeforeDrag = null;
      if (e.dataTransfer && e.dataTransfer.dropEffect === 'none') {
        restoreOrder(rowsHost, before);
        renumberRows(rowsHost);
        return;
      }
      // Nothing moved: no write. A stray click on the grip is not an edit.
      if (before && before.join('\u0000') === currentOrder().join('\u0000')) return;
      commitOrder(el, rowsHost, setlists, currentSetlist);
    });
  }

  rowsHost.addEventListener('dragover', (e) => {
    if (!dragging) return;
    e.preventDefault();
    const target = e.target.closest?.('[data-song]');
    if (!target || target === dragging) return;
    const box = target.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    target.parentNode.insertBefore(dragging, after ? target.nextSibling : target);
    renumberRows(rowsHost);
  });
}

/** Re-stamps each row's "#" cell (always the row's first child, in both
 * `rowHtml` branches) from its current DOM position -- called live during a
 * drag, and after a reorder commits, so the ascending counter never shows a
 * stale position while the underlying order has already moved. */
function renumberRows(rowsHost) {
  [...rowsHost.querySelectorAll('[data-song]')].forEach((row, i) => {
    row.firstElementChild.textContent = String(i + 1);
  });
}

/** Put the rows back in *order* — the DOM is the only record of where they
 *  were before the drag started, and dragover has already moved them. */
function restoreOrder(rowsHost, order) {
  if (!order) return;
  const byslug = new Map(
    [...rowsHost.querySelectorAll('[data-song]')].map((row) => [row.dataset.song, row]),
  );
  // Appending each row in the old order rearranges all of them: appending
  // an existing child MOVES it. `[data-rows]` holds nothing but rows, so
  // the result is exactly `order`.
  for (const slug of order) {
    const row = byslug.get(slug);
    if (row) rowsHost.appendChild(row);
  }
}

/** Read the order off the DOM and write it: `PUT /setlists/{id}/order` with the entry ids
 *  and the version this screen last saw (a stale version is a 409, and the re-fetch below
 *  puts the screen back to what the server says -- two open tabs cannot undo each other). */
async function commitOrder(el, rowsHost, setlists, currentSetlist) {
  const entryIds = [...rowsHost.querySelectorAll('[data-song]')].map((row) => row.dataset.entry);
  try {
    const saved = await put(`/setlists/${encodeURIComponent(currentSetlist)}/order`, {
      entry_ids: entryIds,
      expected_version: Number(rowsHost.dataset.version),
    });
    rowsHost.dataset.version = String(saved.version);
  } catch (err) {
    console.error('dashboard.js: reorder failed', err);
    // Put the screen back to what the file actually says rather than
    // leaving the dragged-to order showing as if it had been saved.
    await switchTo(el, setlists, currentSetlist);
  }
}

/** The open setlist's row in the `/setlists` list: role, member count, `unseen_changes`. */
function currentRow(payload) {
  return payload.setlists.find((s) => s.id === payload.currentSetlist) || null;
}

/** "Changed since you last looked": what other members did since this one last dismissed it
 * (`unseen_changes`, which never includes their own edits). */
function noticeHtml(unseen) {
  const view = noticeView(unseen);
  if (!view) return '';
  return `
    <div class="ui-card d-notice" data-notice role="status">
      <div class="d-notice-main">
        <div class="ui-lbl d-notice-title">${escapeHtml(view.title)}</div>
        <ul class="d-notice-lines">
          ${view.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}
        </ul>
        ${view.more > 0 ? `<div class="ui-sub">${escapeHtml(view.moreText)}</div>` : ''}
      </div>
      <button type="button" class="ui-btn ui-btn--ghost" data-dismiss-notice>Dismiss</button>
    </div>`;
}

/** Dismiss = `POST /setlists/{id}/seen` with the newest change on screen. Cleared locally on
 * success, without a redraw (a redraw would lose whatever else the screen is doing). */
function wireNotice(el, payload) {
  const button = el.querySelector('[data-dismiss-notice]');
  if (!button) return;
  const row = currentRow(payload);
  button.addEventListener('click', async () => {
    const version = seenVersionFor(row && row.unseen_changes);
    if (version === null) return;
    button.disabled = true;
    try {
      await post(`/setlists/${encodeURIComponent(payload.currentSetlist)}/seen`, { version });
    } catch (err) {
      console.error('dashboard.js: could not mark changes as seen', err);
      button.disabled = false;
      return;
    }
    if (current && current.payload === payload) {
      current = { ...current, payload: { ...payload, setlists: withoutUnseen(payload.setlists, payload.currentSetlist) } };
    }
    const strip = el.querySelector('[data-notice]');
    if (strip) strip.remove();
  });
}

/** Failures worth a sentence: a stale version means the screen was out of date (it is redrawn
 * from the server right after), anything else is shown as the server said it. */
function explain(err, what) {
  if (err && err.status === 409 && err.body && err.body.error === 'stale') {
    return `The setlist changed while you were looking. It has been reloaded; ${what} was not done.`;
  }
  return `Could not ${what}: ${(err && err.message) || 'unknown error'}`;
}

/** How many OTHER people a removal or deletion touches: every member but me (the server's
 * `other_members`), known here from the `/setlists` row. */
export function othersAffected(memberCount) {
  return Math.max(0, (memberCount ?? 1) - 1);
}

/** The one question for removing a song or deleting the setlist (docs/11 A: asked exactly once).
 * With other people in the setlist the count is in this question and goes out as
 * `confirm_affected`, so the server's 409 confirm does not ask again (it only does if the count
 * changed meanwhile). */
export function removalModel(kind, { title, name, others }) {
  const who = others > 0 ? ` It is removed for ${others} other ${peopleWord(others)} too.` : '';
  if (kind === 'entry') {
    return dialogModel({
      title: 'Remove from setlist',
      body: `Remove "${title}" from this setlist? The song stays in your library.${who}`,
      confirmLabel: 'Remove',
    });
  }
  return dialogModel({
    title: 'Delete setlist',
    body: `Delete the setlist "${name}"? Its songs stay in your library.${
      others > 0 ? ` ${others} other ${peopleWord(others)} lose${others === 1 ? 's' : ''} it too.` : ''}`,
    confirmLabel: 'Delete setlist',
  });
}

/** The owner's Upload on a row with no recording (web/attach-audio.js). */
function wireAttachAudio(el, payload) {
  for (const button of el.querySelectorAll('[data-attach]')) {
    button.addEventListener('click', async () => {
      const songId = button.closest('[data-song]').dataset.song;
      const { title } = payload.rows.find((r) => r.slug === songId);
      const file = await chooseAudioFile();
      if (!file) return;
      button.disabled = true;
      button.dataset.attaching = ''; // holds back a live redraw (attachLive)
      button.textContent = 'Uploading\u2026';
      try {
        await attachAudio(songId, file, postForm);
      } catch (err) {
        await alertDialog({ title: 'Not uploaded', body: attachErrorText(err, title) });
      }
      // The person may have left, or opened another setlist, while it uploaded.
      if (button.isConnected) await refresh(el, payload.currentSetlist);
    });
  }
}

/** The owner's per-row remove: one question (with the count when others are in the setlist),
 * then the request carries that count. */
function wireRemoveEntry(el, payload) {
  const host = el.querySelector('[data-rows]');
  if (!host || payload.role !== 'owner') return;
  const id = payload.currentSetlist;
  const others = othersAffected((currentRow(payload) || {}).member_count);

  async function remove(button) {
    const rowEl = button.closest('[data-song]');
    const entryId = rowEl && rowEl.dataset.entry;
    if (!entryId) return;
    const row = payload.rows.find((r) => r.entry_id === entryId);
    const title = (row && row.title) || 'this song';
    try {
      const out = await confirmOnce(
        (n) => del(`/setlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`,
          withAffected({ expected_version: payload.version }, n)),
        { model: removalModel('entry', { title, others }), expected: others,
          ctx: { lead: `removing "${title}"`, confirmLabel: 'Yes, remove it' } },
      );
      if (out.cancelled) return;
    } catch (err) {
      console.error('dashboard.js: remove failed', err);
      await alertDialog({ title: 'Not removed', body: explain(err, `remove "${title}"`) });
    }
    await refresh(el, id);
  }

  host.addEventListener('click', (e) => {
    const button = e.target.closest && e.target.closest('[data-remove]');
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    remove(button);
  });
  host.addEventListener('keydown', (e) => {
    const button = e.target.closest && e.target.closest('[data-remove]');
    if (!button || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.stopPropagation();
    remove(button);
  });
}

/** Delete the whole setlist (owner). Same shape as an entry removal: one question, carrying
 * how many other people lose it. Songs stay in the library. */
function wireDeleteSetlist(el, payload) {
  const button = el.querySelector('[data-delete-setlist]');
  if (!button) return;
  const id = payload.currentSetlist;
  const others = othersAffected((currentRow(payload) || {}).member_count);
  const name = payload.name || 'this setlist';
  button.addEventListener('click', async () => {
    try {
      const out = await confirmOnce(
        (n) => del(`/setlists/${encodeURIComponent(id)}`, withAffected({ expected_version: payload.version }, n)),
        { model: removalModel('setlist', { name, others }), expected: others,
          ctx: { lead: `deleting the setlist "${name}"`, confirmLabel: 'Yes, delete it' } },
      );
      if (out.cancelled) return;
    } catch (err) {
      console.error('dashboard.js: delete setlist failed', err);
      await alertDialog({ title: 'Not deleted', body: explain(err, `delete "${name}"`) });
    }
    await refresh(el, null);
  });
}

/** Minutes of practice as "45m", "2h", "4h15". */
export function hoursLabel(minutes) {
  const total = minutes > 0 ? Math.max(1, Math.round(minutes)) : 0;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h${String(rest).padStart(2, '0')}` : `${hours}h`;
}

/** "31 Mar", with the year only when it is not this one. */
export function dateLabel(iso, now = new Date()) {
  const date = new Date(`${iso}T12:00:00Z`);
  const options = { day: 'numeric', month: 'short', timeZone: 'UTC' };
  if (date.getUTCFullYear() !== now.getUTCFullYear()) options.year = 'numeric';
  return date.toLocaleDateString('en-GB', options);
}

/** The forecast in words: what a week needs, what one gets, and when that lands. */
export function verdictText(f, now = new Date()) {
  const pace = hoursLabel(f.pace_minutes_per_week ?? 0);
  const need = f.needed_minutes_per_week === null ? null : hoursLabel(f.needed_minutes_per_week);
  const by = f.ready_on ? dateLabel(f.ready_on, now) : null;
  const doing = `You're doing ${pace} a week; you need ${need}.`;
  switch (f.verdict) {
    case 'ready': return 'Gig ready. Go and annoy the neighbours with something new.';
    case 'past': return 'The gig date has passed. Set the next one.';
    case 'ahead': return `${doing} Ahead: ready ${by}. You may sit down.`;
    case 'on_track': return `${doing} On track: ready by ${by}. Don't get comfortable.`;
    case 'behind':
      return by
        ? `${doing} At this rate: ${by}. The band may have views.`
        : `Nothing in the last 4 weeks, and you need ${need} a week. The songs won't learn themselves.`;
    case 'no_gig':
      return by ? `${pace} a week. At this rate, ready by ${by}.`
        : `${hoursLabel(f.remaining_minutes)} of practice to go.`;
    default:
      return need
        ? `You need ${need} a week. Give it two weeks and I'll say whether you're kidding yourself.`
        : `${hoursLabel(f.remaining_minutes)} of practice to go.`;
  }
}

/** What the run target costs, said where it is chosen: playing time only, at full speed. */
export function runsCostText(runs, totalDurationS) {
  return `${runs} full runs of every song is about ${
    Math.round((runs * (totalDurationS ?? 0)) / 3600)}h of playing.`;
}

/** Next up, inside the gig card: a section to drill or a song to run through. */
export function nextUpHtml(nextUp) {
  if (!nextUp) {
    return '<div class="d-next d-next--empty">Nothing needs you right now.</div>';
  }
  const run = nextUp.kind === 'run';
  let note;
  if (run) {
    const ago = relativeLabel(nextUp.last_run);
    note = ago === null ? 'never run through'
      : `last one ${ago}${ago === 'today' || ago === 'yesterday' ? '' : ' ago'}`;
  } else {
    note = `at ${Math.round(nextUp.target_speed * nextUp.reached)}% &middot; ${
      Math.round((1 - nextUp.reached) * 100)}% below target`;
  }
  return `
    <div class="d-next">
      <div class="d-next-main">
        <div class="ui-lbl d-next-lbl">Next up</div>
        <div class="d-next-title">${escapeHtml(nextUp.song_title)} &mdash; ${
          run ? 'full run' : escapeHtml(nextUp.section_name)}</div>
        <div class="mono d-next-note">${note}</div>
      </div>
      <a class="ui-btn ui-btn--primary d-next-go" href="#/practice/${encodeURIComponent(nextUp.song_slug)}/${encodeURIComponent(nextUp.section_id)}">Practice</a>
    </div>`;
}

const FRESHNESS = [
  ['never_played', 'never played'],
  ['never_run', 'never run through'],
  ['quiet', 'gone quiet'],
];

/** The one card above the songs: how ready, the verdict, what has gone untouched (each a
 * filter on the rows), next up, and for the owner the gig's date and run target. */
export function gigCardHtml(p, { canEdit, filter = null, now = new Date() }) {
  const pct = Math.round((p.progress ?? 0) * 100);
  const weeks = p.weeks_to_gig === null || p.weeks_to_gig === undefined
    ? 'No gig date'
    : `${p.weeks_to_gig} week${p.weeks_to_gig === 1 ? '' : 's'} to the gig`;
  const halves = [
    p.parts === null || p.parts === undefined ? '' : `Parts ${Math.round(p.parts * 100)}%`,
    `Runs ${p.runs_done}/${p.runs_total}`,
  ].filter(Boolean).join(' &middot; ');
  const filters = FRESHNESS.filter(([key]) => p.freshness[key] > 0).map(([key, label]) =>
    `<button type="button" class="d-filter" data-filter="${key}" aria-pressed="${filter === key}">${
      p.freshness[key]} ${label}</button>`).join('');
  return `
    <div class="ui-card d-gig">
      <div class="d-gig-head">
        <span class="ui-lbl">Gig ready</span>
        <span class="d-track"><span class="d-fill${pct >= 100 ? ' d-fill--done' : ''}" style="width:${Math.min(100, pct)}%"></span></span>
        <span class="d-gig-pct">${pct}%</span>
      </div>
      <div class="d-gig-line"><span class="mono">${halves}</span><span>${weeks}${
        canEdit ? ` &middot; <button type="button" class="d-filter" data-gig-edit>${
          p.date ? 'Change' : 'Set gig date'}</button>` : ''}</span></div>
      <div class="d-gig-verdict">${escapeHtml(verdictText(p.forecast, now))}</div>
      ${filters ? `<div class="d-filters">${filters}</div>` : ''}
      ${canEdit ? `<form class="d-form d-gig-form" data-gig-form hidden>
        <label class="ui-numfld"><span>Gig date</span><input class="ui-field" type="date" data-gig-date value="${escapeHtml(p.date ?? '')}"></label>
        <label class="ui-numfld"><span>Full runs per song</span><input class="ui-field mono" type="number" data-gig-runs min="1" max="200" step="1" required value="${p.runs_target}"></label>
        <button type="submit" class="ui-btn ui-btn--primary">Save</button>
        <div class="ui-sub" data-gig-cost>${runsCostText(p.runs_target, p.total_duration_s)}</div>
        <div class="ui-err" data-gig-error></div>
      </form>` : ''}
      ${nextUpHtml(p.next_up)}
    </div>`;
}

/** Which rows the card's freshness filter is showing; null is all of them. Kept across live
 * redraws, dropped when another setlist is opened. */
let filter = null;

function applyFilter(el) {
  for (const row of el.querySelectorAll('[data-rows] [data-song]')) {
    row.hidden = filter !== null && row.dataset.fresh !== filter;
  }
  for (const button of el.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  }
}

function wireGigCard(el, payload, setlists) {
  for (const button of el.querySelectorAll('[data-filter]')) {
    button.addEventListener('click', () => {
      filter = filter === button.dataset.filter ? null : button.dataset.filter;
      applyFilter(el);
    });
  }
  // a filter whose last song has since been played would hide every row, with no button left
  if (filter !== null && !(payload.freshness[filter] > 0)) filter = null;
  applyFilter(el);

  const form = el.querySelector('[data-gig-form]');
  if (!form) return;
  const id = payload.currentSetlist;
  const date = form.querySelector('[data-gig-date]');
  const runs = form.querySelector('[data-gig-runs]');
  el.querySelector('[data-gig-edit]').addEventListener('click', () => {
    form.hidden = !form.hidden;
    if (!form.hidden) date.focus();
  });
  runs.addEventListener('input', () => {
    form.querySelector('[data-gig-cost]').textContent =
      runsCostText(Number(runs.value) || 0, payload.total_duration_s);
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await patch(`/setlists/${encodeURIComponent(id)}`, {
        date: date.value || null, runs_target: Number(runs.value),
        expected_version: payload.version,
      });
    } catch (err) {
      if (!(err && err.status === 409)) {
        form.querySelector('[data-gig-error]').textContent = explain(err, 'save the gig');
        return;
      }
      await alertDialog({ title: 'Not saved', body: explain(err, 'save the gig') });
    }
    await switchTo(el, setlists, id);
  });
}

// KNOWN_TUNINGS is web/tuning.js's mirror of tuning.KNOWN_TUNINGS (Python,
// src/woodshed/tuning.py) -- this file has no way to import a Python module,
// and until 2026-09-12 it kept its own copy of the list (as did capture.js).
// A free-text tuning field let a typo ("Eb" instead of "Eb standard") through
// unnoticed at creation time and only surfaced later as a 400 the first time
// something needed the shift, blanking the whole dashboard (app.js's router
// has no error UI) -- a fixed-choice dropdown can't produce that typo in the
// first place.

/** The tuning dropdown's first, default choice (docs/11 A): a tuning is OPTIONAL on both a
 * setlist and a recording (CLAUDE.md, "Transpose is per song": with either one unset the
 * derived transpose is just 0). A singer's setlist has no tuning, and someone adding a song
 * may not know what the record is in. Its value is '' and nothing is sent for it. */
export const NO_TUNING_LABEL = 'No tuning / not sure';

/** The tuning `<select>` -- never `required`, defaulting to "No tuning / not sure", then every
 * fixed tuning choice (Phase 1's convention: a dropdown, never free text). Shared by the setlist
 * form below and the add-song form's "recording tuning" field. */
export function tuningSelectHtml(width, ariaLabel) {
  const options = KNOWN_TUNINGS.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  // `--w` is the field's width on a wide screen; on a phone every field is full width (ui.css).
  return `<select class="ui-field" data-tuning aria-label="${escapeHtml(ariaLabel)}" style="--w:${width}px">
        <option value="" selected>${NO_TUNING_LABEL}</option>
        ${options}
      </select>`;
}

/** `POST /setlists`'s body: the tuning only when one was chosen. */
export function setlistCreateBody(name, tuning) {
  return tuning ? { name, tuning } : { name };
}

/** The add-song upload's text fields, in order: `recording_tuning` only when one was chosen. */
export function songUploadFields({ title, artist, tuning }) {
  const fields = [['title', title], ['artist', artist]];
  if (tuning) fields.push(['recording_tuning', tuning]);
  return fields;
}

/** A name + tuning + submit form, shared by the empty state and the
 * pills row's "+ New setlist" toggle. `onCreated(slug)` runs after a
 * successful POST /api/setlist. */
function createSetlistFormHtml() {
  return `
    <form data-form class="d-form">
      <input class="ui-field" data-name placeholder="Setlist name" aria-label="Setlist name" required style="--w:220px">
      ${tuningSelectHtml(200, 'The band\u2019s tuning (optional)')}
      <button type="submit" class="ui-btn ui-btn--primary">Create</button>
      <div data-error class="ui-err"></div>
    </form>`;
}

function wireCreateSetlistForm(container, onCreated) {
  const form = container.querySelector('[data-form]');
  const errorEl = form.querySelector('[data-error]');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.textContent = '';
    const name = form.querySelector('[data-name]').value.trim();
    const tuning = form.querySelector('[data-tuning]').value;
    if (!name) return;
    try {
      const created = await post('/setlists', setlistCreateBody(name, tuning));
      await onCreated(created.id);
    } catch (err) {
      errorEl.textContent = err.message;
    }
  });
}

/**
 * @param {HTMLElement} el
 * @param {any} payload
 * @returns {void}
 */
export function mount(el, payload) {
  if (!payload.setlists || payload.setlists.length === 0) renderEmpty(el);
  else render(el, payload);
  return attachLive(el);
}

/** What is on screen right now: the root element, the payload it was drawn from, and the open
 * setlist's id. Null while the "create your first setlist" state shows. Live updates read it. */
let current = null;

function renderEmpty(el) {
  current = null;
  const captureEnabled = capabilities().capture === true;
  const devicesEnabled = capabilities().devices === true;
  const user = getSession().user;
  el.innerHTML = `
    <div class="ws-dash ui-page d-empty">
      ${dashBarHtml(emptyMenuHtml({ captureEnabled, devicesEnabled, user }))}
      <div class="d-empty-body">
        <div class="ui-prose">No setlists yet. Create your first one.</div>
        <div data-create-setlist>${createSetlistFormHtml()}</div>
        ${captureEnabled ? `<a href="#/capture" class="ui-btn ui-btn--ghost">
          Or capture some audio first &rarr;</a>` : ''}
      </div>
    </div>`;
  el.querySelector('[data-sign-out]').addEventListener('click', () => { signOut(); });
  wireMenu(el);
  wireCreateSetlistForm(el.querySelector('[data-create-setlist]'), async (id) => {
    setCurrentSetlist(id);
    const setlists = await get('/setlists');
    await switchTo(el, setlists, id);
  });
}

/** Re-read everything and redraw, keeping setlist *wantId* open when it still exists (else the
 * first one, else the empty state) -- after a removal, a deletion, or a live event. */
async function refresh(el, wantId) {
  const setlists = await get('/setlists');
  if (setlists.length === 0) { renderEmpty(el); return; }
  const id = setlists.some((s) => s.id === wantId) ? wantId : setlists[0].id;
  await switchTo(el, setlists, id);
}

/**
 * Live updates (task 3.5): the hub says a setlist changed, the screen re-reads and redraws, so
 * an owner's removal, addition or reorder reaches a member without a reload. Events burst (a
 * reorder is one event, a join another), so they coalesce for a moment; a redraw is held back
 * while an upload is running or a row is being dragged, so it never throws away work in hand.
 * Returns the unmount function (unsubscribes, and stops a redraw already in flight).
 */
function attachLive(el) {
  let alive = true;
  let timer = null;
  let wantDashboard = false;

  function schedule(dashboard, delay = 250) {
    wantDashboard = wantDashboard || dashboard;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }
  async function run() {
    timer = null;
    if (!alive) return;
    const dashboard = wantDashboard;
    if (el.querySelector('[data-add-song] :disabled, [data-attaching], .row.dragging, [data-gig-form]:not([hidden])')) { schedule(dashboard, 1500); return; }
    wantDashboard = false;
    try {
      if (!current || dashboard) {
        const id = current && current.id;
        const setlists = await get('/setlists');
        if (!alive) return;
        if (setlists.length === 0) { renderEmpty(el); return; }
        const open = setlists.some((s) => s.id === id) ? id : setlists[0].id;
        const next = await get(`/setlists/${encodeURIComponent(open)}/dashboard`);
        if (!alive) return;
        render(el, { setlists, currentSetlist: open, ...next });
      } else {
        const setlists = await get('/setlists');
        if (!alive || !current) return;
        render(el, { ...current.payload, setlists });
      }
    } catch (err) {
      console.warn('dashboard.js: live refresh failed', err);
    }
  }

  const offChanged = onSetlistChanged((event) => {
    schedule(liveAction(event, current && current.id) === 'dashboard');
  });
  // Events sent while the socket was down are gone: after a reconnect, read it all again.
  const offReconnect = onReconnect(() => schedule(true, 0));
  return () => {
    alive = false;
    clearTimeout(timer);
    offChanged();
    offReconnect();
  };
}

/** The ⋯ menu: the button opens and closes it; a click anywhere else on the screen, Escape, or
 * choosing an entry closes it. The listeners sit on the screen's own root, which every render
 * replaces, so nothing outlives the screen (app.js's container is shared with other screens). */
function wireMenu(el) {
  const root = el.querySelector('.ws-dash');
  const button = root.querySelector('[data-menu]');
  const list = root.querySelector('[data-menu-list]');
  const setOpen = (open) => {
    list.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  };
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(list.hidden);
  });
  root.addEventListener('click', (e) => {
    if (list.hidden) return;
    const item = e.target.closest && e.target.closest('[data-menu-list] a, [data-menu-list] button');
    if (item || !list.contains(e.target)) setOpen(false);
  });
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !list.hidden) { setOpen(false); button.focus(); }
  });
}

/** Re-composes the dashboard for setlist *id* and re-renders in place -- used both
 * by the initial mount and by a pill click (see decision 1 above: this
 * never goes through app.js's router). */
async function switchTo(el, setlists, id) {
  setCurrentSetlist(id);
  const dashboard = await get(`/setlists/${encodeURIComponent(id)}/dashboard`);
  render(el, { setlists, currentSetlist: id, ...dashboard });
}

function render(el, payload) {
  const { setlists, currentSetlist } = payload;
  current = { el, payload, id: currentSetlist };
  const captureEnabled = capabilities().capture === true;
  const devicesEnabled = capabilities().devices === true;
  const canEdit = payload.role === 'owner';
  const user = getSession().user;
  const memberCount = (currentRow(payload) || {}).member_count;

  const pills = setlists.map((s) => `
    <button type="button" class="d-pill${s.id === currentSetlist ? ' sel' : ''}" aria-pressed="${s.id === currentSetlist}" data-setlist="${escapeHtml(s.id)}">${escapeHtml(s.name)}${
      s.id !== currentSetlist && (s.unseen_changes || []).length > 0
        ? '<span class="d-dot" title="Changed since you last looked"></span>' : ''
    }</button>
  `).join('');

  // docs/11 E: ONE layout on every width, the phone dashboard's -- a bar with the app name and
  // the ⋯ menu, the setlist pills, a summary line, Next up, then the songs as rows. A wide screen
  // only adds (css/dashboard.css, under the wide query): the column labels, the grip, and the
  // Sections and Full song cells.
  el.innerHTML = `
    <div class="ws-dash ui-page">
      ${dashBarHtml(menuHtml({
        canEdit, currentSetlist, memberCount, captureEnabled, devicesEnabled, user }))}
      <nav class="d-pills" data-pills aria-label="Setlists">${pills}<button type="button" class="d-pill d-pill--new" data-new-setlist-toggle>+ New setlist</button></nav>
      <div class="d-new-setlist" data-new-setlist-form hidden>
        ${createSetlistFormHtml()}
      </div>
      <div class="ui-sub d-summary">${escapeHtml(summaryText(payload))}${
        captureEnabled && payload.needs_audio_count > 0 ? ' &middot; <a href="#/capture" class="d-summary-link">Capture audio &rarr;</a>' : ''}</div>

      ${noticeHtml((currentRow(payload) || {}).unseen_changes)}
      <div class="d-hero">
        ${gigCardHtml(payload, { canEdit, filter })}
      </div>

      <div class="d-list">
        ${headHtml()}
        <div data-rows data-version="${payload.version ?? 0}">${payload.rows.map((row, i) => rowHtml(row, i + 1, canEdit, payload.runs_target)).join('')}</div>
      </div>

      ${canEdit ? '' : `<div class="d-owner-only" data-owner-only>${
        escapeHtml(ownerOnlyText(currentRow(payload)))}</div>`}
      ${canEdit ? `<div class="d-add">
        <button type="button" class="ui-btn d-add-btn" data-add-toggle aria-expanded="false">+ Add song</button>
        <form data-add-song class="d-form">
          <label class="ui-btn d-file">
            <span data-file-label class="d-file-label">Choose audio file&hellip;</span>
            <input data-file type="file" accept="audio/*" required style="display:none">
          </label>
          <input class="ui-field" data-title placeholder="Title" aria-label="Title" required style="--w:200px">
          <input class="ui-field" data-artist placeholder="Artist" aria-label="Artist" style="--w:170px">
          ${tuningSelectHtml(190, 'The recording\u2019s tuning (optional)')}
          <button type="submit" class="ui-btn ui-btn--primary" data-submit>Add song</button>
          <div data-importing class="ui-sub d-importing" style="display:none">Uploading&hellip; reading the file, this can take a few seconds</div>
          <div data-error class="ui-err"></div>
        </form>
      </div>` : ''}

      <footer class="d-foot mono">
        <div>${payload.rows.length} SONGS IN THIS SETLIST &middot; ${playingTimeLabel(payload.total_duration_s).toUpperCase()} PLAYING TIME</div>
        <div>${setlists.length} SETLIST${setlists.length === 1 ? '' : 'S'}</div>
      </footer>
    </div>`;

  for (const button of el.querySelectorAll('[data-setlist]')) {
    button.addEventListener('click', () => {
      filter = null;
      switchTo(el, setlists, button.dataset.setlist);
    });
  }

  wireReorder(el, setlists, currentSetlist, canEdit);
  wireGigCard(el, payload, setlists);
  wireRemoveEntry(el, payload);
  wireAttachAudio(el, payload);
  wireDeleteSetlist(el, payload);
  wireNotice(el, payload);

  el.querySelector('[data-sign-out]').addEventListener('click', () => { signOut(); });
  wireMenu(el);

  const newSetlistForm = el.querySelector('[data-new-setlist-form]');
  const newSetlistToggle = el.querySelector('[data-new-setlist-toggle]');
  newSetlistToggle.addEventListener('click', () => {
    newSetlistForm.hidden = !newSetlistForm.hidden;
    newSetlistToggle.setAttribute('aria-expanded', String(!newSetlistForm.hidden));
    if (!newSetlistForm.hidden) newSetlistForm.querySelector('[data-name]').focus();
  });
  wireCreateSetlistForm(newSetlistForm, async (id) => {
    const freshSetlists = await get('/setlists');
    await switchTo(el, freshSetlists, id);
  });

  // Adding a song is the owner's (a member sees the "Only X can add songs" line instead), and
  // the form stays folded behind "+ Add song" on every width until asked for.
  if (!canEdit) return;
  const addToggle = el.querySelector('[data-add-toggle]');
  addToggle.addEventListener('click', () => {
    const box = el.querySelector('.d-add');
    const open = box.classList.toggle('open');
    addToggle.textContent = open ? 'Close' : '+ Add song';
    addToggle.setAttribute('aria-expanded', String(open));
    if (open) el.querySelector('[data-file]').closest('label').scrollIntoView({ block: 'center', behavior: 'smooth' });
  });

  const addSongForm = el.querySelector('[data-add-song]');
  const addSongError = addSongForm.querySelector('[data-error]');
  const addSongSubmit = addSongForm.querySelector('[data-submit]');
  const addSongImporting = addSongForm.querySelector('[data-importing]');
  const fileInput = addSongForm.querySelector('[data-file]');
  const fileLabel = addSongForm.querySelector('[data-file-label]');
  fileInput.addEventListener('change', () => {
    fileLabel.textContent = fileInput.files[0]?.name ?? 'Choose audio file…';
  });
  addSongForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    addSongError.textContent = '';
    const file = fileInput.files[0];
    const title = addSongForm.querySelector('[data-title]').value.trim();
    const artist = addSongForm.querySelector('[data-artist]').value.trim();
    const tuning = addSongForm.querySelector('[data-tuning]').value;
    if (!file || !title) return;
    // Found live 2026-09-06, Paolo: POST /api/song/upload binds the file
    // AND runs cli.analyze_after_bind (tempo detection, librosa) before it
    // returns -- a real file can take several seconds, and with no
    // feedback at all it read as "not working" rather than "still
    // importing". Disable the form and say so for exactly that window;
    // switchTo() below replaces this whole screen on success, so there is
    // nothing to re-enable there -- only the catch path needs to restore
    // it, for a retry.
    for (const field of addSongForm.elements) field.disabled = true;
    addSongSubmit.textContent = 'Uploading…';
    addSongImporting.style.display = 'block';
    try {
      const formData = new FormData();
      formData.append('file', file);
      for (const [key, value] of songUploadFields({ title, artist, tuning })) formData.append(key, value);
      // Two calls, not one -- POST /songs only creates the song and stores the file;
      // adding it to THIS setlist is a separate owner write against the setlist's
      // version (a stale one is a 409, and nothing is half-added: the song exists
      // either way and can be added again).
      const bound = await postForm('/songs', formData);
      await post(`/setlists/${encodeURIComponent(currentSetlist)}/entries`, {
        song_id: bound.id, expected_version: payload.version,
      });
      await switchTo(el, setlists, currentSetlist);
    } catch (err) {
      addSongError.textContent = err.message;
      addSongImporting.style.display = 'none';
      addSongSubmit.textContent = 'Add song';
      for (const field of addSongForm.elements) field.disabled = false;
    }
  });
}
