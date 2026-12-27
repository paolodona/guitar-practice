/**
 * screens/scales.js — scale shapes on the neck: `#/scales`. Pick a key and a scale, then any
 * positions together and any strings (All, or none picked, is every one); the roots stand out;
 * Play walks what is shown up and down.
 *
 * The instrument and its tuning are the trainer's setting too (web/instrument.js); names follow the
 * shape whatever the tuning and only the sound follows it. The last choice is remembered in this browser and nowhere else.
 */

import { on } from '../actions.js';
import { changeSetting, fieldsHtml, offsetsOf, sheetHtml } from '../instrument.js';
import { cellAttrs, neckHtml, playTone } from '../neck.js';
import { keyName, notesFor, runOf, SCALES, spell, toggled } from '../scales.js';
import { barHtml, escapeHtml } from '../ui.js';

const STORED = 'practice.scales';
const STEP_MS = 380;

function remembered() {
  const start = { key: 9, scale: 'minor-pentatonic', shapes: [1], strings: [], degrees: false };
  try {
    const kept = { ...start, ...JSON.parse(localStorage.getItem(STORED) ?? '{}') };
    const count = SCALES[kept.scale]?.steps.length;
    const within = (list, low, high) => Array.isArray(list) && list.every((n) => Number.isInteger(n) && n >= low && n <= high);
    if (count && kept.key >= 0 && kept.key < 12 && within(kept.shapes, 1, count) && within(kept.strings, 0, 5)) return kept;
  } catch { /* no storage, or not ours: start afresh */ }
  return start;
}

export function mount(el, payload) {
  let { state } = payload;
  const settings = { ...payload.settings };
  const pick = remembered();
  const open = () => state.strings.map((s) => s.open);
  pick.strings = pick.strings.filter((s) => s < state.strings.length);
  let audio = null;
  let gone = false;
  let playing = 0; // the timer of the note being played

  const $ = (q) => el.querySelector(q);
  const notes = () => notesFor(pick.scale, pick.key, pick.shapes, pick.strings, open());

  const groups = [...new Set(Object.values(SCALES).map((s) => s.group))];
  el.innerHTML = `<div class="fb ui-page fb-scales">${barHtml({ back: '#/', title: 'Scales',
    end: '<button type="button" class="ui-btn ui-btn--ghost" data-sheet>Settings</button>' })}
    <div class="fb-pick">
      <select class="ui-field" data-pick="key" aria-label="Key"></select>
      <select class="ui-field" data-pick="scale" aria-label="Scale">${groups.map((g) => `<optgroup label="${g}">${Object.entries(SCALES).filter(([, s]) => s.group === g).map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('')}</optgroup>`).join('')}</select>
    </div>
    <div class="fb-shapes" role="group" aria-label="Positions" data-shapes></div>
    <div class="fb-shapes fb-strings" role="group" aria-label="Strings" data-strings></div>
    <div data-neck></div>
    <div class="fb-under"><button type="button" class="ui-btn ui-btn--primary" data-play>Play</button>
      <button type="button" class="ui-btn" data-degrees></button></div></div>`;

  function draw() {
    stop();
    const { steps, degrees } = SCALES[pick.scale];
    $('[data-pick=key]').innerHTML = Array.from({ length: 12 }, (_, k) => `<option value="${k}"${k === pick.key ? ' selected' : ''}>${keyName(pick.scale, k)}</option>`).join('');
    $('[data-pick=scale]').value = pick.scale;
    const chip = (what, value, on, label, name) => `<button type="button" class="ui-chip" data-${what}="${value}" aria-pressed="${on}" aria-label="${name}">${label}</button>`;
    $('[data-shapes]').innerHTML = steps.map((_, i) => chip('shape', i + 1, pick.shapes.includes(i + 1), i + 1, `Position ${i + 1}`)).join('')
      + chip('shape', 'all', !pick.shapes.length, 'All', 'All positions');
    $('[data-strings]').innerHTML = state.strings.map((s, i) => chip('string', i, pick.strings.includes(i), s.short, s.name)).join('')
      + chip('string', 'all', !pick.strings.length, 'All', 'All strings');
    $('[data-degrees]').textContent = pick.degrees ? 'Show names' : 'Show degrees';
    const names = spell(pick.scale, pick.key);
    const shown = notes();
    const at = new Map(shown.map((p) => [`${p.string}.${p.fret}`, p]));
    const frets = shown.map((p) => p.fret);
    const some = pick.shapes.length > 0;
    const from = some ? Math.max(0, Math.min(...frets) - 1) : 0;
    $('[data-neck]').innerHTML = neckHtml({
      strings: state.strings,
      cls: some ? 'fb-neck--shape' : '', from, to: some ? Math.max(...frets) + 1 : 19,
      off: pick.strings.length ? state.strings.map((_, i) => i).filter((i) => !pick.strings.includes(i)) : [],
      cell(place) {
        const p = at.get(`${place.string}.${place.fret}`);
        if (!p) return '';
        const root = p.degree === 0;
        return `<button type="button" ${cellAttrs(p, root ? ' fb-cell--3' : ' fb-cell--2', from)} data-place="${p.string}.${p.fret}" aria-label="${names[p.degree]}${root ? ', root' : ''}, fret ${p.fret}"><span>${pick.degrees ? degrees[p.degree] : names[p.degree]}</span></button>`;
      },
    });
  }

  function context() {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    return audio;
  }

  function sound({ string, fret }) {
    playTone(context(), state.strings[string].open + fret + offsetsOf(state, settings)[string]);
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

  function change(to) {
    Object.assign(pick, to);
    draw();
    try { localStorage.setItem(STORED, JSON.stringify(pick)); } catch { /* not remembered */ }
  }

  function openSettings() {
    stop();
    $('.fb').insertAdjacentHTML('beforeend', sheetHtml('Settings', `<div class="fb-set">${fieldsHtml(state, settings)}<div class="ui-err" data-set-error></div></div>`));
    $('[data-close]').focus();
  }

  function closeSettings() {
    $('[data-sheet-back]')?.remove();
    $('[data-sheet]').focus();
  }

  async function onSetting(field) {
    const key = field.dataset.set;
    field.disabled = true; // one change at a time
    const changed = await changeSetting(state, settings, key, field.value);
    if (gone) return;
    state = changed.state;
    if (key === 'instrument' && !changed.error) change({ strings: [] }); // another neck, other strings
    const set = $('.fb-set');
    if (!set) return;
    set.innerHTML = `${fieldsHtml(state, settings)}<div class="ui-err" data-set-error>${escapeHtml(changed.error)}</div>`;
    $(`[data-set=${key}]`).focus();
  }

  function onKey(ev) { if (ev.key === 'Escape' && $('[data-sheet-back]')) closeSettings(); }

  function onClick(ev) {
    if ('sheetBack' in ev.target.dataset) { closeSettings(); return; }
    const button = ev.target.closest('button');
    if (!button) return;
    const { dataset } = button;
    if ('sheet' in dataset) openSettings();
    else if ('close' in dataset) closeSettings();
    else if ('play' in dataset) { if (playing) stop(); else play(); } else if ('degrees' in dataset) change({ degrees: !pick.degrees });
    else if (dataset.shape || dataset.string) {
      const [what, list, count] = dataset.shape ? ['shape', 'shapes', SCALES[pick.scale].steps.length] : ['string', 'strings', state.strings.length];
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
    if (ev.target.dataset.set) { onSetting(ev.target); return; }
    const what = ev.target.dataset.pick;
    if (what === 'key') change({ key: Number(ev.target.value) });
    if (what === 'scale') {
      const id = ev.target.value;
      change({ scale: id, shapes: pick.shapes.filter((n) => n <= SCALES[id].steps.length) });
    }
  }

  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  document.addEventListener('keydown', onKey);
  const offPlay = on('play_pause', () => { if (playing) stop(); else if (!$('[data-sheet-back]')) play(); });
  draw();

  return () => {
    gone = true;
    clearTimeout(playing);
    offPlay();
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
    document.removeEventListener('keydown', onKey);
    audio?.close().catch(() => {});
  };
}
