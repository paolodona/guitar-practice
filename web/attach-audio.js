// web/attach-audio.js — uploading a recording to a song that has none (POST /songs/{id}/audio),
// shared by the dashboard row and the song screen's ⋯ menu. The song's owner only; the server
// refuses anyone else, and refuses a song that already has a recording.

import { clock } from './screens/song-mobile.js';

/** Open the browser's file picker. Resolves the chosen file, or null when it is cancelled. */
export function chooseAudioFile(doc = document) {
  return new Promise((resolve) => {
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.style.display = 'none';
    const done = () => { input.remove(); resolve(input.files[0] ?? null); };
    input.addEventListener('change', done);
    input.addEventListener('cancel', done);
    doc.body.append(input); // some phones only open a picker that is in the page
    input.click();
  });
}

export function attachAudio(songId, file, postForm) {
  const form = new FormData();
  form.append('file', file);
  return postForm(`/songs/${encodeURIComponent(songId)}/audio`, form);
}

/** What a failed upload says. */
export function attachErrorText(err, title) {
  const body = (err && err.body) || {};
  switch (body.error) {
    case 'not_audio': return 'That is not an audio file the app can read.';
    case 'quota': return 'There is not enough storage left in your account for this file.';
    case 'too_large': return `That file is too big. The limit is ${Math.round(body.max_bytes / (1024 * 1024))} MB.`;
    case 'has_audio': return `"${title}" already has a recording.`;
    case 'too_short': return `That recording is ${clock(body.duration_s)} long, too short for the sections already marked in "${title}". Is it the same version of the song?`;
    default: return `Could not upload a recording of "${title}": ${(err && err.message) || 'unknown error'}`;
  }
}
