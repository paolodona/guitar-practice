/**
 * screens/recordings.js — route `#/recordings`: the songs the GX-100 Bridge recorded on this
 * computer, to be named and added to the library. Recording itself is started in the Bridge's
 * window (gx100 docs/18). The audio travels from the Bridge to this page over 127.0.0.1 and is
 * uploaded with the signed-in session, so the Bridge holds no login.
 *
 * A recording is deleted from the computer only after the server has it, or when asked.
 */
import { currentSetlist, get, post, postForm } from '../app.js';
import bridge from '../bridge.js';
import { confirmDialog } from '../confirm.js';
import { attachErrorText } from '../attach-audio.js';
import { barHtml, escapeHtml } from '../ui.js';

export function lengthLabel(seconds) {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "20270101-214512-02" -> "1 Jan, 21:45, part 2". */
export function takeLabel(id) {
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\d\d-(\d\d)/.exec(id || '');
  if (!m) return String(id);
  const month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[Number(m[2]) - 1];
  return `${Number(m[3])} ${month}, ${m[4]}:${m[5]}, part ${Number(m[6])}`;
}

/**
 * Put one recording in the library. `to` is `{songId}` for a song that has no recording, or
 * `{title, artist, setlist}` for a new one (`setlist` {id, version} or null).
 * Resolves `{warning}` ('' when all went well); throws when nothing was uploaded.
 */
export async function addToLibrary(blob, id, to, api) {
  const form = new FormData();
  form.append('file', blob, `${id}.wav`);
  if (to.songId) {
    await api.postForm(`/songs/${encodeURIComponent(to.songId)}/audio`, form);
    return { warning: '' };
  }
  form.append('title', to.title);
  if (to.artist) form.append('artist', to.artist);
  const song = await api.postForm('/songs', form);
  if (!to.setlist) return { warning: '' };
  try {
    await api.post(`/setlists/${encodeURIComponent(to.setlist.id)}/entries`, {
      song_id: song.id, expected_version: to.setlist.version,
    });
  } catch {
    return { warning: 'It is in your library, but was not added to the set list.' };
  }
  return { warning: '' };
}

/** @param {HTMLElement} el */
export function mount(el) {
  const api = { post, postForm };
  let unmounted = false;
  let takes = null;
  let seen = null; // the Bridge's count at the last list, so typing is not redrawn away
  let setlists = [];
  let needs = [];
  let message = '';
  const urls = new Set();

  async function load() {
    const s = bridge.state();
    seen = `${s.connected} ${s.takes}`;
    if (!s.connected) { takes = null; render(); return; }
    const out = await bridge.listTakes();
    try {
      const [sl, songs] = await Promise.all([get('/setlists'), get('/songs')]);
      setlists = sl.filter((x) => x.role === 'owner');
      needs = songs.songs.filter((x) => x.owned && x.needs_audio);
    } catch (err) {
      message = err.message;
    }
    if (unmounted) return;
    takes = out.ok ? out.takes : [];
    if (!out.ok) message = out.message;
    render();
  }

  function takeHtml(t) {
    const here = setlists.some((x) => x.id === currentSetlist()) ? currentSetlist() : '';
    return `
      <div class="ui-row ui-stack" data-take="${escapeHtml(t.id)}">
        <div class="ui-row-name">${escapeHtml(takeLabel(t.id))} · ${lengthLabel(t.seconds)}</div>
        ${t.gap ? '<div class="ui-sub">The sound card dropped some audio here. Listen before keeping it.</div>' : ''}
        ${needs.length ? `<select class="ui-field" data-song aria-label="Which song">
          <option value="">A new song</option>
          ${needs.map((x) => `<option value="${escapeHtml(x.id)}">${escapeHtml(x.title)}</option>`).join('')}
        </select>` : ''}
        <div class="ui-col" data-new>
          <input class="ui-field" data-title placeholder="Title" aria-label="Title">
          <input class="ui-field" data-artist placeholder="Artist" aria-label="Artist">
          <select class="ui-field" data-setlist aria-label="Set list">
            <option value="">No set list</option>
            ${setlists.map((x) => `<option value="${escapeHtml(x.id)}"${x.id === here ? ' selected' : ''}>${escapeHtml(x.name)}</option>`).join('')}
          </select>
        </div>
        <div class="ui-actions">
          <button class="ui-btn ui-btn--primary" type="button" data-add>Add to library</button>
          <button class="ui-btn" type="button" data-play>Listen</button>
          <button class="ui-btn ui-btn--danger" type="button" data-delete>Delete</button>
        </div>
        <div data-player></div>
        <div class="ui-sub" data-said></div>
      </div>`;
  }

  function render() {
    const s = bridge.state();
    const body = !s.connected
      ? '<div class="ui-sub">The Bridge is not connected. Set it up under Devices, and start it on this computer.</div>'
      : takes === null ? '<div class="ui-sub">Loading…</div>'
        : takes.length === 0 ? '<div class="ui-sub">Nothing recorded. Press Record in the Bridge window, play the song, then press Stop.</div>'
          : takes.map(takeHtml).join('');
    el.innerHTML = `
      <div class="ui-page">
        ${barHtml({ back: '#/devices', backLabel: 'Back to devices', title: 'Recordings', sub: 'On this computer' })}
        <section class="ui-section ui-col">
          <div class="ui-card">${body}</div>
          <div class="ui-sub" data-message>${escapeHtml(message)}</div>
        </section>
      </div>`;
    el.querySelectorAll('[data-take]').forEach(wire);
  }

  function wire(row) {
    const id = row.dataset.take;
    const q = (sel) => row.querySelector(sel);
    const said = (text) => { q('[data-said]').textContent = text; };
    const busy = (on) => row.querySelectorAll('button, input, select').forEach((n) => { n.disabled = on; });

    async function fetchTake() {
      const out = await bridge.getTake(id, (done, total) => said(`Fetching ${Math.round((done / total) * 100)} %`));
      if (!out.ok) throw new Error(out.message);
      said('');
      return out.blob;
    }

    q('[data-song]')?.addEventListener('change', (e) => { q('[data-new]').style.display = e.target.value ? 'none' : ''; });
    q('[data-play]').addEventListener('click', async () => {
      try {
        const url = URL.createObjectURL(await fetchTake());
        urls.add(url);
        q('[data-player]').innerHTML = `<audio controls autoplay src="${url}"></audio>`;
      } catch (err) { said(err.message); }
    });
    q('[data-delete]').addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Delete this recording?', body: 'It cannot be got back.', confirmLabel: 'Delete' }))) return;
      const out = await bridge.deleteTake(id);
      if (!out.ok) said(out.message);
    });
    q('[data-add]').addEventListener('click', async () => {
      const songId = q('[data-song]')?.value || '';
      const title = q('[data-title]').value.trim();
      if (!songId && !title) { said('Give it a title first.'); return; }
      const chosen = setlists.find((x) => x.id === q('[data-setlist]').value);
      const name = songId ? needs.find((x) => x.id === songId).title : title;
      busy(true);
      try {
        const blob = await fetchTake();
        said('Uploading…');
        const { warning } = await addToLibrary(blob, id, songId ? { songId }
          : { title, artist: q('[data-artist]').value.trim(), setlist: chosen || null }, api);
        message = warning || `Added “${name}”.`;
        await bridge.deleteTake(id);
        await load();
      } catch (err) {
        said(err.body ? attachErrorText(err, name) : err.message);
        busy(false);
      }
    });
  }

  render();
  load();
  const off = bridge.onChange((s) => { if (!unmounted && `${s.connected} ${s.takes}` !== seen) load(); });

  return function unmount() {
    unmounted = true;
    off();
    for (const url of urls) URL.revokeObjectURL(url);
  };
}
