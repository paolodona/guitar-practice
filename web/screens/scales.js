/**
 * screens/scales.js — scale shapes on the neck: `#/scales`. Pick a key and a scale, then any
 * positions together and any strings (All, or none picked, is every one); the roots stand out;
 * Play walks what is shown up and down. Below are the scale's chords, each a way into Triads.
 *
 * The instrument and its tuning are the trainer's setting too (web/instrument.js); names follow the
 * shape whatever the tuning and only the sound follows it. The last choice is remembered in this browser and nowhere else.
 */

import { on } from '../actions.js';
import { scaleTitle } from '../chords.js';
import { offsetsOf } from '../instrument.js';
import { cellAttrs, neckHtml } from '../neck.js';
import { pick as remember, picksOf } from '../picks.js';
import { keyName, notesFor, runOf, SCALES, spell, toggled } from '../scales.js';
import { chipHtml, chordsHtml, toolBarHtml, toolkit } from '../tools.js';

const STEP_MS = 380;

function remembered() {
  const start = { key: 9, scale: 'minor-pentatonic', shapes: [1], strings: [], degrees: false };
  const kept = picksOf('scales', start);
  const count = SCALES[kept.scale]?.steps.length;
  const within = (list, low, high) => Array.isArray(list) && list.every((n) => Number.isInteger(n) && n >= low && n <= high);
  return count && kept.key >= 0 && kept.key < 12 && within(kept.shapes, 1, count) && within(kept.strings, 0, 5) ? kept : start;
}

export function mount(el, payload) {
  const kit = toolkit(el, payload, { changed: (another) => retuned(another) });
  const { $ } = kit;
  const pick = remembered();
  const open = () => kit.state.strings.map((s) => s.open);
  pick.strings = pick.strings.filter((s) => s < kit.state.strings.length);
  let playing = 0; // the timer of the note being played

  const notes = () => notesFor(pick.scale, pick.key, pick.shapes, pick.strings, open());

  const groups = [...new Set(Object.values(SCALES).map((s) => s.group))];
  el.innerHTML = `<div class="fb ui-page fb-scales">${toolBarHtml('scales')}
    <div class="fb-pick">
      <select class="ui-field" data-pick="key" aria-label="Key"></select>
      <select class="ui-field" data-pick="scale" aria-label="Scale">${groups.map((g) => `<optgroup label="${g}">${Object.entries(SCALES).filter(([, s]) => s.group === g).map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('')}</optgroup>`).join('')}</select>
    </div>
    <div class="fb-shapes" role="group" aria-label="Positions" data-shapes></div>
    <div class="fb-shapes fb-strings" role="group" aria-label="Strings" data-strings></div>
    <div data-neck></div>
    <div class="fb-under"><button type="button" class="ui-btn ui-btn--primary" data-play>Play</button>
      <button type="button" class="ui-btn" data-degrees></button></div>
    <section class="fb-more" data-chords></section></div>`;

  function draw() {
    stop();
    const { steps, degrees } = SCALES[pick.scale];
    $('[data-pick=key]').innerHTML = Array.from({ length: 12 }, (_, k) => `<option value="${k}"${k === pick.key ? ' selected' : ''}>${keyName(pick.scale, k)}</option>`).join('');
    $('[data-pick=scale]').value = pick.scale;
    $('[data-shapes]').innerHTML = steps.map((_, i) => chipHtml('shape', i + 1, pick.shapes.includes(i + 1), i + 1, `Position ${i + 1}`)).join('')
      + chipHtml('shape', 'all', !pick.shapes.length, 'All', 'All positions');
    $('[data-strings]').innerHTML = kit.state.strings.map((s, i) => chipHtml('string', i, pick.strings.includes(i), s.short, s.name)).join('')
      + chipHtml('string', 'all', !pick.strings.length, 'All', 'All strings');
    $('[data-chords]').innerHTML = `<h2>Chords in ${scaleTitle(pick.scale, pick.key)}</h2>${chordsHtml(pick.scale, pick.key)}`;
    $('[data-degrees]').textContent = pick.degrees ? 'Show names' : 'Show degrees';
    const names = spell(pick.scale, pick.key);
    const shown = notes();
    const at = new Map(shown.map((p) => [`${p.string}.${p.fret}`, p]));
    const frets = shown.map((p) => p.fret);
    const some = pick.shapes.length > 0;
    const from = some ? Math.max(0, Math.min(...frets) - 1) : 0;
    $('[data-neck]').innerHTML = neckHtml({
      strings: kit.state.strings,
      cls: some ? 'fb-neck--shape' : '', from, to: some ? Math.max(...frets) + 1 : 19,
      off: pick.strings.length ? kit.state.strings.map((_, i) => i).filter((i) => !pick.strings.includes(i)) : [],
      cell(place) {
        const p = at.get(`${place.string}.${place.fret}`);
        if (!p) return '';
        const root = p.degree === 0;
        return `<button type="button" ${cellAttrs(p, root ? ' fb-cell--3' : ' fb-cell--2', from)} data-place="${p.string}.${p.fret}" aria-label="${names[p.degree]}${root ? ', root' : ''}, fret ${p.fret}"><span>${pick.degrees ? degrees[p.degree] : names[p.degree]}</span></button>`;
      },
    });
  }

  function sound({ string, fret }) {
    kit.tone(kit.state.strings[string].open + fret + offsetsOf(kit.state, kit.settings)[string]);
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    const cell = $(`[data-place="${string}.${fret}"]`);
    cell?.classList.add('fb-cell--now');
    cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function stop() {
    clearTimeout(playing);
    playing = 0;
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    $('[data-play]').textContent = 'Play';
  }

  function play() {
    const run = runOf(notes(), open());
    const next = (i) => {
      if (i === run.length) { stop(); return; }
      sound(run[i]);
      playing = setTimeout(next, STEP_MS, i + 1);
    };
    next(0);
    $('[data-play]').textContent = 'Stop';
  }

  /** Another instrument has other strings; another tuning only sounds different. */
  function retuned(another) { if (another) change({ strings: [] }); else stop(); }

  function change(to) {
    Object.assign(pick, to);
    draw();
    remember('scales', to);
  }

  function onClick(ev) {
    if (kit.click(ev)) return;
    const { dataset } = ev.target.closest('button, a');
    if ('play' in dataset) { if (playing) stop(); else play(); } else if ('degrees' in dataset) change({ degrees: !pick.degrees });
    else if (dataset.shape || dataset.string) {
      const [what, list, count] = dataset.shape ? ['shape', 'shapes', SCALES[pick.scale].steps.length] : ['string', 'strings', kit.state.strings.length];
      const value = dataset[what];
      change({ [list]: value === 'all' ? [] : toggled(pick[list], Number(value), count) });
      $(`[data-${what}="${value}"]`).focus(); // the row was drawn again
    } else if (dataset.place) {
      const [string, fret] = dataset.place.split('.').map(Number);
      stop();
      sound({ string, fret });
    }
  }

  function onChange(ev) {
    if (ev.target.dataset.set) { kit.change(ev.target); return; }
    const what = ev.target.dataset.pick;
    if (what === 'key') change({ key: Number(ev.target.value) });
    if (what === 'scale') {
      const id = ev.target.value;
      change({ scale: id, shapes: pick.shapes.filter((n) => n <= SCALES[id].steps.length) });
    }
  }

  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  const offPlay = on('play_pause', () => { if (playing) stop(); else if (!kit.sheetOpen()) play(); });
  draw();

  return () => {
    kit.dispose();
    clearTimeout(playing);
    offPlay();
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
  };
}
