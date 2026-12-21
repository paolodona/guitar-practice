// web/changed-notice.js — the pure side of "Changed since you last looked" and of the live
// updates (docs/09 task 3.5). No DOM, no socket: screens/dashboard.js and screens/practice.js
// do the drawing, this decides what to say and when.
//
// `unseen_changes` (GET /setlists) is `[{seq, version, kind, actor, summary, ...}]`, changes by
// somebody else since this member's `last_seen_version`. A live event
// (`setlist_changed`: {setlist_id, version, kind, actor_display_name, summary}) carries no song id,
// so the practice banner matches an entry removal to the song on screen by its quoted title.

export const NOTICE_TITLE = 'Changed since you last looked';
export const NOTICE_MAX_LINES = 5;
export const KEEPS_PLAYING = 'Your loop keeps playing.';

export function noticeView(unseen) {
  if (!Array.isArray(unseen) || unseen.length === 0) return null;
  const lines = unseen.slice(0, NOTICE_MAX_LINES).map((c) => c.summary);
  const more = unseen.length - lines.length;
  return { title: NOTICE_TITLE, lines, more, moreText: more > 0 ? `and ${more} more` : '' };
}

/** The version to POST to /seen: the newest change on screen, never the setlist's current
 * version (a change that landed after the fetch must stay unseen). */
export function seenVersionFor(unseen) {
  if (!Array.isArray(unseen) || unseen.length === 0) return null;
  return Math.max(...unseen.map((c) => c.version));
}

/** `setlists` with *id*'s unseen list emptied; the input is left alone. */
export function withoutUnseen(setlists, id) {
  return setlists.map((s) => (s.id === id ? { ...s, unseen_changes: [] } : s));
}

/** 'dashboard' (re-fetch the open setlist's screen) or 'setlists' (only the pill row/counts). */
export function liveAction(event, currentSetlistId) {
  return event && currentSetlistId && event.setlist_id === currentSetlistId ? 'dashboard' : 'setlists';
}

export function describeEvent(event) {
  return `${event.actor_display_name || 'Someone'} ${event.summary || 'changed the setlist'}`;
}

const BANNER_KINDS = new Set(['defaults_changed', 'tuning_changed', 'deleted']);

/**
 * The non-blocking banner for a member on the practice screen, or null. Only changes that
 * could concern the song being practised qualify, and none of them stops or reloads anything.
 * @param {{setlist_id, kind, actor_display_name, summary}} event
 * @param {{setlistId: string|null, title: string}} song
 */
export function practiceBanner(event, song) {
  if (!event || !song.setlistId || event.setlist_id !== song.setlistId) return null;
  const actor = event.actor_display_name || 'Someone';
  if (event.kind === 'entry_removed') {
    if (!song.title || !String(event.summary || '').includes(`'${song.title}'`)) return null;
    return { kind: event.kind, text: `${actor} removed this song from the setlist. ${KEEPS_PLAYING}` };
  }
  if (BANNER_KINDS.has(event.kind)) {
    return { kind: event.kind, text: `${describeEvent(event)}. ${KEEPS_PLAYING}` };
  }
  return null;
}
