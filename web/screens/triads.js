/**
 * screens/triads.js — where a three-note chord lies: `#/triads`. A root and a kind of chord, on three
 * neighbouring strings, in each of its inversions; design/Tools.mockup.html is the design.
 *
 * With the low string dropped its shapes move, unlike on Scales: a chord with one wrong note is
 * not the chord. Names stay those of the instrument as a whole.
 */

import { on } from '../actions.js';
import { chordName, keysWith, NOTES, spellChord, triadAt, TRIADS } from '../chords.js';
import { offsetsOf } from '../instrument.js';
import { cellAttrs, neckHtml } from '../neck.js';
import { pick as remember, picksOf } from '../picks.js';
import { keyName, SCALES } from '../scales.js';
import { chipHtml, toolBarHtml, toolkit } from '../tools.js';

const INVERSIONS = ['Root position', '1st inversion', '2nd inversion'];
const NOTE_MS = 260;

export function mount(el, payload) {
  const kit = toolkit(el, payload, { changed: () => draw() });
  const { $ } = kit;
  /** `low` is the lowest of the three strings, null the highest three; `inversion` null is all. */
  const pick = picksOf('triads', { root: 0, type: 'major', low: null, inversion: null, degrees: false });
  if (!TRIADS[pick.type] || !NOTES[pick.root]) Object.assign(pick, { root: 0, type: 'major' });
  let playing = false;

  /** Each string's open note, as if the instrument as a whole were in standard. */
  const open = () => offsetsOf(kit.state, kit.settings).map((off, i) => kit.state.strings[i].open + off - kit.detune());
  const last = () => kit.state.strings.length - 3;
  const low = () => Math.min(pick.low ?? last(), last());

  /** The shapes on show, lowest on the neck first. */
  function shapes() {
    return [0, 1, 2].filter((i) => pick.inversion === null || pick.inversion === i)
      .map((inversion) => ({ inversion, places: triadAt(pick, low(), inversion, open()) }))
      .sort((a, b) => a.places[0].fret - b.places[0].fret);
  }

  el.innerHTML = `<div class="fb ui-page fb-scales fb-triads">${toolBarHtml('triads')}
    <div class="fb-pick"><select class="ui-field" data-pick="root" aria-label="Root"></select>
      <select class="ui-field" data-pick="type" aria-label="Kind of chord">${Object.entries(TRIADS).map(([id, t]) => `<option value="${id}">${t.name}</option>`).join('')}</select></div>
    <div class="fb-shapes" role="group" aria-label="Strings" data-lows></div>
    <div class="fb-shapes fb-strings" role="group" aria-label="Inversion" data-inversions></div>
    <div data-neck></div>
    <div class="fb-under"><button type="button" class="ui-btn ui-btn--primary" data-play>Play</button>
      <button type="button" class="ui-btn" data-degrees></button></div>
    <section class="fb-more" data-keys></section></div>`;

  function draw() {
    stop();
    const { strings } = kit.state;
    const { like, degrees } = TRIADS[pick.type];
    $('[data-pick=root]').innerHTML = NOTES.map((_, k) => `<option value="${k}"${k === pick.root ? ' selected' : ''}>${keyName(like, k)}</option>`).join('');
    $('[data-pick=type]').value = pick.type;
    $('[data-lows]').innerHTML = strings.slice(0, -2).map((_, s) => chipHtml('low', s, s === low(), strings.slice(s, s + 3).map((x) => x.short).join(' '))).join('');
    $('[data-inversions]').innerHTML = ['Root', '1st', '2nd'].map((n, i) => chipHtml('inversion', i, pick.inversion === i, n, INVERSIONS[i])).join('')
      + chipHtml('inversion', 'all', pick.inversion === null, 'All', 'All inversions');
    $('[data-degrees]').textContent = pick.degrees ? 'Show names' : 'Show degrees';
    const names = spellChord(pick);
    const shown = shapes();
    const at = new Map(shown.flatMap((s) => s.places).map((p) => [`${p.string}.${p.fret}`, p]));
    const frets = [...at.values()].map((p) => p.fret);
    const from = Math.max(0, Math.min(...frets) - 1);
    $('[data-neck]').innerHTML = `${neckHtml({
      strings, cls: 'fb-neck--shape', from, to: Math.max(...frets) + 1,
      off: strings.map((_, s) => s).filter((s) => s < low() || s > low() + 2),
      cell(place) {
        const p = at.get(`${place.string}.${place.fret}`);
        if (!p) return '';
        return `<button type="button" ${cellAttrs(p, p.tone ? ' fb-cell--2' : ' fb-cell--3', from)} data-place="${p.string}.${p.fret}" aria-label="${names[p.tone]}${p.tone ? '' : ', root'}, fret ${p.fret}"><span>${(pick.degrees ? degrees : names)[p.tone]}</span></button>`;
      },
    })}<p class="fb-where ui-sub">${shown.map(({ inversion, places }) => {
      const [a, b] = [Math.min(...places.map((p) => p.fret)), Math.max(...places.map((p) => p.fret))];
      return `<span>${INVERSIONS[inversion]}: ${a === b ? (a ? `fret ${a}` : 'open strings') : `frets ${a} to ${b}`}</span>`;
    }).join('')}</p>`;
    const keys = keysWith(pick);
    $('[data-keys]').innerHTML = `<h2>${keys.length ? `Keys with ${chordName(pick)}` : `${chordName(pick)} is in no major or natural minor key`}</h2>
      <div class="fb-chords">${keys.map(({ id, key }) => `<a href="#/scales" data-scale="${id}.${key}">${keyName(id, key)}<small>${SCALES[id].name.match(/major|minor/i)[0].toLowerCase()}</small></a>`).join('')}</div>`;
  }

  function sound({ string, fret }) {
    kit.tone(kit.state.strings[string].open + fret + offsetsOf(kit.state, kit.settings)[string]);
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    const cell = $(`[data-place="${string}.${fret}"]`);
    cell?.classList.add('fb-cell--now');
    cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function stop() {
    kit.hush();
    playing = false;
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    $('[data-play]').textContent = 'Play';
  }

  function play() {
    let t = 0;
    for (const { places } of shapes()) {
      for (const p of places) { kit.later(() => sound(p), t); t += NOTE_MS; }
      t += NOTE_MS;
    }
    kit.later(stop, t);
    playing = true;
    $('[data-play]').textContent = 'Stop';
  }

  function change(to) {
    Object.assign(pick, to);
    remember('triads', to);
    draw();
  }

  function onClick(ev) {
    if (kit.click(ev)) return;
    const { dataset } = ev.target.closest('button, a');
    if ('play' in dataset) { if (playing) stop(); else play(); } else if ('degrees' in dataset) change({ degrees: !pick.degrees });
    else if (dataset.low) { change({ low: Number(dataset.low) }); $(`[data-low="${dataset.low}"]`).focus(); } else if (dataset.inversion) {
      change({ inversion: dataset.inversion === 'all' ? null : Number(dataset.inversion) });
      $(`[data-inversion="${dataset.inversion}"]`).focus(); // the row was drawn again
    } else if (dataset.place) {
      const [string, fret] = dataset.place.split('.').map(Number);
      stop();
      sound({ string, fret });
    }
  }

  function onChange(ev) {
    const { value, dataset } = ev.target;
    if (dataset.pick === 'root') change({ root: Number(value) });
    else if (dataset.pick === 'type') change({ type: value });
    else kit.change(ev.target);
  }

  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  const offPlay = on('play_pause', () => { if (playing) stop(); else if (!kit.sheetOpen()) play(); });
  draw();

  return () => {
    offPlay();
    kit.dispose();
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
  };
}
