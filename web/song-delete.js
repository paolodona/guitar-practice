// web/song-delete.js — deleting a song, asked exactly once (docs/11 A, "no double asks").
//
// Shared by screens/song.js and screens/song-mobile.js, which used to ask twice: a plain
// window.confirm, then -- when the song sat in a setlist other people use -- the 409 confirm
// dialog with the count. Now the screen works out who else loses the song BEFORE asking (the
// shared setlists it can see that hold it, and their members), puts that count and those names
// in the one question, and sends it as `confirm_affected`. The server still decides: if it
// counts differently (someone joined, or a setlist this person is not in holds the song) it
// answers 409 confirm and the dialog opens again with the real number -- a second question
// only when there is something new to say. If the look-up fails the question is the plain one
// and the server's 409, if any, is the second.
//
// Pure apart from the `get` / `del` / `ask` it is handed, so it runs under node.

import { confirmOnce, dialogModel, namesSentence, peopleWord } from './confirm.js';

const enc = encodeURIComponent;

/** The other people who lose song `songId` if it is deleted, as far as this person can see:
 * members (not me) of every shared setlist I belong to whose rows hold the song.
 * @returns {Promise<{count: number, names: string[]}>} */
export async function songDeleteAudience(songId, get) {
  const lists = await get('/setlists');
  const people = new Map();
  for (const s of lists || []) {
    if (!(s.member_count > 1)) continue;
    const dash = await get(`/setlists/${enc(s.id)}/dashboard`);
    if (!((dash && dash.rows) || []).some((r) => r.slug === songId)) continue;
    const members = await get(`/setlists/${enc(s.id)}/members`);
    for (const m of members || []) if (!m.me) people.set(m.user_id, m.display_name || 'someone');
  }
  const names = [...people.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return { count: people.size, names };
}

/** The one question. `audience` null = unknown (the look-up failed). */
export function songDeleteModel(title, audience) {
  const n = audience ? audience.count : 0;
  return dialogModel({
    title: 'Delete this song',
    body: `Delete "${title}"? It leaves your library and every setlist you own. `
      + 'Your practice history for it is kept.',
    detail: n > 0 ? `It is also removed for ${n} ${peopleWord(n)}: ${namesSentence(audience.names, n)}.` : '',
    confirmLabel: 'Delete song',
    danger: true,
  });
}

/**
 * Ask once and delete. Resolves `{cancelled}`; a failure rejects (the caller says so in an
 * alertDialog -- `deleteSongErrorText` has the words).
 */
export async function deleteSong({ songId, title, get, del }, ask) {
  let audience = null;
  try { audience = await songDeleteAudience(songId, get); } catch { audience = null; }
  const path = `/songs/${enc(songId)}`;
  const opts = {
    model: songDeleteModel(title, audience),
    expected: audience ? audience.count : undefined,
    ctx: { lead: `deleting "${title}"`, confirmLabel: 'Yes, delete it' },
  };
  const send = (n) => (n === undefined ? del(path) : del(path, { confirm_affected: n }));
  const out = ask ? await confirmOnce(send, opts, ask) : await confirmOnce(send, opts);
  return { cancelled: out.cancelled };
}

/** What a failed delete says. 409 in_shared_setlist is an older server's answer for the same
 * situation; kept so that case still reads well. */
export function deleteSongErrorText(err, title) {
  const shared = err && err.status === 409 && err.body && err.body.error === 'in_shared_setlist';
  return shared
    ? `"${title}" is in a setlist other people belong to. Take it out of that setlist first.`
    : `Could not delete "${title}": ${(err && err.message) || 'unknown error'}`;
}
