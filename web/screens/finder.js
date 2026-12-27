/**
 * screens/finder.js — what goes with these notes: `#/finder`. Tap a few notes, or play them, and it
 * lists the scales that have them all, then the chosen one's chords and progressions; from there
 * to Scales and Triads. design/Tools.mockup.html is the design.
 *
 * It listens with the trainer's ear (web/pitch.js), so one note at a time. It never says whether what
 * I played was right: it only writes the note down. When the app makes a sound it stops
 * listening, or it would write down its own.
 */

import {
  chordName, chordsOf, deciding, fitting, homeOf, NOTES, notesIn, PROGRESSIONS, scaleTitle, triadOf,
} from '../chords.js';
import { offsetsOf } from '../instrument.js';
import { pick as remember, picksOf } from '../picks.js';
import { listen, NoteTracker } from '../pitch.js';
import { spell } from '../scales.js';
import { chordsHtml, toolBarHtml, toolkit } from '../tools.js';

const BEAT_MS = 750;

export function mount(el, payload) {
  const kit = toolkit(el, payload, { changed: () => draw(), quiet: () => quiet() });
  const { $ } = kit;
  /** `moved` is the home I chose, null while it follows the notes; `scale` the one looked at. */
  const pick = picksOf('finder', { notes: [], moved: null, scale: null });
  if (!Array.isArray(pick.notes) || !pick.notes.every((n) => NOTES[n])) Object.assign(pick, { notes: [], moved: null });
  let stopMic = null; // while listening
  let asking = false;
  let said = '';

  const home = () => (pick.notes.includes(pick.moved) ? pick.moved : homeOf(pick.notes));

  /** What to list: the scales with every note, or failing that those that miss one. */
  function found() {
    const all = fitting(pick.notes, home());
    return all.length ? { ids: all, near: false } : { ids: fitting(pick.notes, home(), 1), near: true };
  }

  function headline({ ids, near }) {
    if (!ids.length) return 'No scale comes close to these notes. Tap one to take it out.';
    if (near) return 'No scale has them all. These miss one note:';
    const chord = triadOf(pick.notes);
    return `${chord ? `That\u2019s the chord ${chordName(chord)}. ` : ''}${ids.length === 1 ? 'One scale has' : `These ${ids.length} scales have`} ${chord ? 'it' : pick.notes.length === 1 ? 'that note' : 'all your notes'}:`;
  }

  function rowHtml(id, chosen, near) {
    const at = notesIn(id, home());
    const notes = near ? `without ${NOTES[pick.notes.find((n) => !at.includes(n))]}`
      : spell(id, home()).map((n, i) => (pick.notes.includes(at[i]) ? `<b>${n}</b>` : `<span>${n}</span>`)).join('');
    return `<button type="button" class="fb-fit" data-fit="${id}" aria-pressed="${chosen}"><span>${scaleTitle(id, home())}</span><span class="fb-fit-notes">${notes}</span></button>`;
  }

  function resultHtml() {
    if (!pick.notes.length) return ['<p class="fb-found">Tap a few notes, or play them</p><p class="ui-sub">The first note is home, or the root if they make a chord.</p>', ''];
    const here = found();
    const list = `<p class="fb-found" role="status">${headline(here)}</p>`;
    if (!here.ids.length) return [list, ''];
    const id = here.ids.includes(pick.scale) ? pick.scale : here.ids[0];
    const pair = here.near ? [] : deciding(pick.notes, home(), here.ids);
    const chords = chordsOf(id, home());
    const title = scaleTitle(id, home());
    return [`${list}<div class="fb-fits" role="group" aria-label="Scales">${here.ids.map((x) => rowHtml(x, x === id, here.near)).join('')}</div>
      ${pair.length ? `<div class="fb-decide"><span>To narrow it down, add</span>${pair.map((n) => `<button type="button" class="ui-btn" data-note="${n}">${NOTES[n]}</button>`).join('<span>or</span>')}</div>` : ''}`,
    `<h2>Chords in ${title}</h2>${chordsHtml(id, home(), pick.notes)}
      ${chords.length === 7 ? PROGRESSIONS.map((p) => `<button type="button" class="fb-prog" data-prog="${p}"><i>${p.map((d) => chords[d - 1].numeral).join(' ')}</i>${p.map((d) => `<span>${chords[d - 1].name}</span>`).join('')}<em>Play</em></button>`).join('') : ''}
      <a class="ui-btn ui-btn--primary fb-go" href="#/scales" data-scale="${id}.${home()}">See ${title} on the neck</a>`];
  }

  function draw() {
    kit.hush();
    const kept = document.activeElement?.dataset ?? {};
    const focus = kept.note ? `[data-note="${kept.note}"]` : kept.fit ? `[data-fit="${kept.fit}"]` : ['mic', 'clear', 'home'].filter((k) => k in kept).map((k) => `[data-${k}]`)[0];
    const [list, chords] = resultHtml();
    const none = pick.notes.length ? '' : ' disabled';
    $('[data-find]').innerHTML = `<div>
      <div class="fb-notes" role="group" aria-label="Your notes">${NOTES.map((n, i) => `<button type="button" data-note="${i}" aria-pressed="${pick.notes.includes(i)}"${i === home() ? ' class="fb-home-note"' : ''}>${n}</button>`).join('')}</div>
      <div class="fb-tell"><button type="button" class="ui-btn" data-mic>${stopMic ? 'Stop listening' : 'Listen'}</button><button type="button" class="ui-btn ui-btn--ghost" data-clear${none}>Clear</button>
        <select class="ui-field" data-home aria-label="Home note"${none}>${pick.notes.length ? pick.notes.map((n) => `<option value="${n}"${n === home() ? ' selected' : ''}>Home is ${NOTES[n]}</option>`).join('') : '<option>No notes yet</option>'}</select></div>
      <p class="ui-sub" data-said aria-live="polite">${said}</p>
      ${list}</div><section>${chords}</section>`;
    if (focus) $(focus)?.focus({ preventScroll: true });
  }

  function change(to) {
    Object.assign(pick, to);
    remember('finder', to);
    draw();
  }

  /** New notes: back to the likeliest scale. */
  const setNotes = (notes) => change({ notes, scale: null, ...(notes.includes(pick.moved) ? {} : { moved: null }) });

  // ---------------------------------------------------------------- the ear
  const tracker = new NoteTracker((midi) => {
    const note = (((midi - kit.detune()) % 12) + 12) % 12;
    said = `Heard ${NOTES[note]}. Play one note at a time.`;
    if (pick.notes.includes(note)) $('[data-said]').textContent = said; else setNotes([...pick.notes, note]);
  });

  function heardRange() {
    const pitches = offsetsOf(kit.state, kit.settings).map((off, i) => kit.state.strings[i].open + off);
    return [Math.min(...pitches) - 2, Math.max(...pitches) + 21];
  }

  async function startMic() {
    if (asking) return;
    asking = true;
    said = 'Waiting for permission.';
    draw();
    try {
      const stop = await listen(kit.context(), tracker, { range: heardRange });
      if (kit.gone) { stop(); return; }
      stopMic = stop;
      said = 'Play one note at a time.';
    } catch (err) {
      console.warn('finder.js: no microphone', err);
      said = 'No microphone. Allow it for this site in the browser, or tap the notes.';
    } finally { asking = false; }
    if (!kit.gone) draw();
  }

  function quiet() {
    if (!stopMic) return;
    stopMic();
    stopMic = null;
    said = '';
    $('[data-mic]').textContent = 'Listen';
    $('[data-said]').textContent = '';
  }

  // ---------------------------------------------------------------- events
  function playProgression(row) {
    quiet();
    kit.hush();
    const id = $('[data-fit][aria-pressed=true]').dataset.fit;
    const chords = chordsOf(id, home());
    const names = row.querySelectorAll('span');
    const degrees = row.dataset.prog.split(',');
    degrees.forEach((d, i) => kit.later(() => {
      names[i - 1]?.classList.remove('fb-now');
      names[i].classList.add('fb-now');
      kit.strum(chords[d - 1]);
    }, i * BEAT_MS));
    kit.later(() => kit.hush(), degrees.length * BEAT_MS);
  }

  function onClick(ev) {
    if (kit.click(ev)) return;
    const button = ev.target.closest('button, a');
    const { dataset } = button;
    if (dataset.note) {
      const n = Number(dataset.note);
      if (!stopMic) said = '';
      if (pick.notes.includes(n)) { setNotes(pick.notes.filter((x) => x !== n)); return; }
      setNotes([...pick.notes, n]);
      if (!stopMic) kit.tone(52 + ((n + 8) % 12) + kit.detune());
    } else if ('clear' in dataset) { if (!stopMic) said = ''; setNotes([]); }
    else if ('mic' in dataset) { if (stopMic) quiet(); else startMic(); } else if (dataset.fit) change({ scale: dataset.fit });
    else if (dataset.prog) playProgression(button);
  }

  function onChange(ev) {
    if ('home' in ev.target.dataset) change({ moved: Number(ev.target.value), scale: null });
    else kit.change(ev.target);
  }

  /** Out of sight, do not keep listening. */
  function onHide() { if (document.visibilityState === 'hidden') quiet(); }

  el.innerHTML = `<div class="fb ui-page">${toolBarHtml('finder')}<div class="fb-find" data-find></div></div>`;
  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  document.addEventListener('visibilitychange', onHide);
  draw();

  return () => {
    stopMic?.();
    kit.dispose();
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
    document.removeEventListener('visibilitychange', onHide);
  };
}
