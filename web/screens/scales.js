/**
 * screens/scales.js — scale shapes on the neck, one at a time or all at once: `#/scales`.
 * Pick a key, a scale and a shape; the roots stand out; Play walks it up and down.
 *
 * Names follow the shape whatever the tuning, as in the trainer, and the sound follows the tuning
 * set there. The last choice is remembered in this browser and nowhere else.
 */

import { on } from '../actions.js';
import { cellAttrs, neckHtml, playTone } from '../neck.js';
import { everyNote, keyName, OPEN, runOf, SCALES, shape, spell } from '../scales.js';
import { barHtml } from '../ui.js';

const STORED = 'practice.scales';
const STEP_MS = 380;

function remembered() {
  const start = { key: 9, scale: 'minor-pentatonic', shape: 1, degrees: false };
  try {
    const kept = { ...start, ...JSON.parse(localStorage.getItem(STORED) ?? '{}') };
    const shapes = SCALES[kept.scale]?.steps.length;
    if (shapes && kept.key >= 0 && kept.key < 12 && kept.shape >= 0 && kept.shape <= shapes) return kept;
  } catch { /* no storage, or not ours: start afresh */ }
  return start;
}

export function mount(el, payload) {
  const offsets = payload.state.tunings[payload.settings.tuning] ?? OPEN.map(() => 0);
  const pick = remembered();
  let audio = null;
  let playing = 0; // the timer of the note being played

  const $ = (q) => el.querySelector(q);
  const notes = () => (pick.shape ? shape(pick.scale, pick.key, pick.shape) : everyNote(pick.scale, pick.key));

  const groups = [...new Set(Object.values(SCALES).map((s) => s.group))];
  el.innerHTML = `<div class="fb ui-page fb-scales">${barHtml({ back: '#/', title: 'Scales' })}
    <div class="fb-pick">
      <select class="ui-field" data-pick="key" aria-label="Key"></select>
      <select class="ui-field" data-pick="scale" aria-label="Scale">${groups.map((g) => `<optgroup label="${g}">${Object.entries(SCALES).filter(([, s]) => s.group === g).map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('')}</optgroup>`).join('')}</select>
    </div>
    <div class="fb-shapes" role="group" aria-label="Shape" data-shapes></div>
    <div data-neck></div>
    <div class="fb-under"><button type="button" class="ui-btn ui-btn--primary" data-play>Play</button>
      <button type="button" class="ui-btn" data-degrees></button></div></div>`;

  function draw() {
    stop();
    const { steps, degrees } = SCALES[pick.scale];
    $('[data-pick=key]').innerHTML = Array.from({ length: 12 }, (_, k) => `<option value="${k}"${k === pick.key ? ' selected' : ''}>${keyName(pick.scale, k)}</option>`).join('');
    $('[data-pick=scale]').value = pick.scale;
    $('[data-shapes]').innerHTML = [...steps.keys()].map((i) => i + 1).concat(0)
      .map((n) => `<button type="button" class="ui-chip" data-shape="${n}" aria-pressed="${n === pick.shape}">${n || 'All'}</button>`).join('');
    $('[data-degrees]').textContent = pick.degrees ? 'Show names' : 'Show degrees';
    $('[data-play]').hidden = !pick.shape;
    const names = spell(pick.scale, pick.key);
    const shown = notes();
    const at = new Map(shown.map((p) => [`${p.string}.${p.fret}`, p]));
    const frets = shown.map((p) => p.fret);
    const from = pick.shape ? Math.max(0, Math.min(...frets) - 1) : 0;
    $('[data-neck]').innerHTML = neckHtml({
      cls: pick.shape ? 'fb-neck--shape' : '', from, to: pick.shape ? Math.max(...frets) + 1 : 19,
      cell(place) {
        const p = at.get(`${place.string}.${place.fret}`);
        if (!p) return '';
        const root = p.degree === 0;
        return `<button type="button" ${cellAttrs(p, root ? ' fb-cell--3' : ' fb-cell--0', from)} data-place="${p.string}.${p.fret}" aria-label="${names[p.degree]}${root ? ', root' : ''}, fret ${p.fret}"><span>${pick.degrees ? degrees[p.degree] : names[p.degree]}</span></button>`;
      },
    });
  }

  function context() {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    return audio;
  }

  function sound({ string, fret }) {
    playTone(context(), OPEN[string] + fret + offsets[string]);
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    $(`[data-place="${string}.${fret}"]`)?.classList.add('fb-cell--now');
  }

  function stop() {
    clearTimeout(playing);
    playing = 0;
    $('.fb-cell--now')?.classList.remove('fb-cell--now');
    $('[data-play]').textContent = 'Play';
  }

  function play() {
    const run = runOf(notes());
    const next = (i) => {
      if (i === run.length) { stop(); return; }
      sound(run[i]);
      playing = setTimeout(next, STEP_MS, i + 1);
    };
    next(0);
    $('[data-play]').textContent = 'Stop';
  }

  function change(to) {
    Object.assign(pick, to);
    draw();
    try { localStorage.setItem(STORED, JSON.stringify(pick)); } catch { /* not remembered */ }
  }

  function onClick(ev) {
    const button = ev.target.closest('button');
    if (!button) return;
    const { dataset } = button;
    if ('play' in dataset) { if (playing) stop(); else play(); } else if ('degrees' in dataset) change({ degrees: !pick.degrees });
    else if (dataset.shape) {
      change({ shape: Number(dataset.shape) });
      $(`[data-shape="${pick.shape}"]`).focus();
    } else if (dataset.place) {
      const [string, fret] = dataset.place.split('.').map(Number);
      stop();
      sound({ string, fret });
    }
  }

  function onChange(ev) {
    const what = ev.target.dataset.pick;
    if (what === 'key') change({ key: Number(ev.target.value) });
    if (what === 'scale') {
      const id = ev.target.value;
      change({ scale: id, shape: Math.min(pick.shape, SCALES[id].steps.length) });
    }
  }

  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  const offPlay = on('play_pause', () => { if (playing) stop(); else if (pick.shape) play(); });
  draw();

  return () => {
    clearTimeout(playing);
    offPlay();
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
    audio?.close().catch(() => {});
  };
}
