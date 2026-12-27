/**
 * tools.js — what the neck's four pages share: the row of tabs, and for Scales, Triads and Finder
 * the settings sheet, the sound, and a scale's chords as buttons.
 */

import { chordsOf, spellChord, tonesOf, TRIADS } from './chords.js';
import { changeSetting, fieldsHtml, offsetsOf, sheetHtml } from './instrument.js';
import { playTone } from './neck.js';
import { pick } from './picks.js';
import { escapeHtml } from './ui.js';

/** Notes is the fretboard trainer. */
export const TOOLS = [['fretboard', 'Notes'], ['scales', 'Scales'], ['triads', 'Triads'], ['finder', 'Finder']];

export function toolBarHtml(here) {
  return `<header class="ui-bar"><a class="ui-back" href="#/" aria-label="Back" title="Back">&#8249;</a>
    <nav class="fb-tabs" aria-label="Tools">${TOOLS.map(([page, name]) => `<a class="ui-chip" href="#/${page}"${page === here ? ' aria-current="page"' : ''}>${name}</a>`).join('')}</nav>
    <button type="button" class="ui-more" data-sheet="settings" aria-label="Settings" title="Settings">&#8943;</button></header>`;
}

export const chipHtml = (what, value, on, label, name = label) => `<button type="button" class="ui-chip" data-${what}="${value}" aria-pressed="${on}" aria-label="${name}">${label}</button>`;

/** The chords of a scale; those with every one of *notes* are outlined. */
export function chordsHtml(id, key, notes = []) {
  return `<div class="fb-chords">${chordsOf(id, key).map((c) => `<button type="button" data-chord="${c.root}.${c.type}"${notes.length && notes.every((n) => tonesOf(c).includes(n)) ? ' class="fb-has"' : ''}>${c.name}<small>${c.numeral}</small></button>`).join('')}</div>
    <div class="fb-chord" data-chord-said aria-live="polite"><span>Tap a chord to hear it.</span></div>`;
}

/**
 * One page's shared workings. `changed(another)` is called when the tuning, or with *another* the
 * instrument, is not what it was; `quiet()` before the app makes a sound or opens its settings.
 */
export function toolkit(el, payload, { changed, quiet = () => {} }) {
  const $ = (q) => el.querySelector(q);
  let audio = null;
  let out = null;
  let timers = [];
  let gone = false;

  const kit = {
    state: payload.state,
    settings: { ...payload.settings },
    $,
    get gone() { return gone; },

    /** Semitones the instrument as a whole is tuned from standard. A drop tuning's low string is the
     * odd one out, so ask the highest. */
    detune: () => offsetsOf(kit.state, kit.settings).at(-1),

    /** Each string's open note, as if the instrument as a whole were in standard: only a dropped
     * string is not where it was, and what is on it moves. */
    open: () => offsetsOf(kit.state, kit.settings).map((off, i) => kit.state.strings[i].open + off - kit.detune()),

    context() {
      audio ??= new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      return audio;
    },

    tone(midi) { playTone(kit.context(), midi); },

    later(fn, ms) { timers.push(setTimeout(fn, ms)); },

    /** Stop whatever is being played and put its lights out. */
    hush() {
      timers.forEach(clearTimeout);
      timers = [];
      for (const lit of el.querySelectorAll('.fb-now')) lit.classList.remove('fb-now');
    },

    strum(chord) {
      const ctx = kit.context();
      if (!out) { out = ctx.createGain(); out.gain.value = 0.5; out.connect(ctx.destination); } // three at once
      const mixed = { get currentTime() { return ctx.currentTime; }, createGain: () => ctx.createGain(), createOscillator: () => ctx.createOscillator(), destination: out };
      TRIADS[chord.type].tones.forEach((t, i) => kit.later(() => playTone(mixed, 48 + chord.root + t + kit.detune()), i * 40));
    },

    sheetOpen: () => Boolean($('[data-sheet-back]')),

    /** The clicks every page has. True when it was one of them. */
    click(ev) {
      if ('sheetBack' in ev.target.dataset) { closeSheet(); return true; }
      const button = ev.target.closest('button, a');
      if (!button) return true;
      const { dataset } = button;
      if ('sheet' in dataset) openSheet();
      else if ('close' in dataset) closeSheet();
      else if (dataset.chord) {
        const [root, type] = dataset.chord.split('.');
        const chord = { root: Number(root), type };
        quiet();
        kit.hush();
        for (const b of el.querySelectorAll('[data-chord]')) b.classList.toggle('fb-now', b === button);
        const said = $('[data-chord-said]');
        said.innerHTML = `<span>${button.firstChild.textContent}: ${spellChord(chord).join(' ')}</span><a class="ui-btn" href="#/triads" data-triad="${dataset.chord}">See triads</a>`;
        kit.strum(chord);
      } else if (dataset.triad) { // the link itself is followed by web/nav.js
        const [root, type] = dataset.triad.split('.');
        pick('triads', { root: Number(root), type, inversion: null });
      } else if (dataset.scale) {
        const [scale, key] = dataset.scale.split('.');
        pick('scales', { scale, key: Number(key), shapes: [1], strings: [] });
      } else return false;
      return true;
    },

    async change(field) {
      const key = field.dataset.set;
      if (!key) return false;
      field.disabled = true; // one change at a time
      const { state, error } = await changeSetting(kit.state, kit.settings, key, field.value);
      if (gone) return true;
      kit.state = state;
      const sheet = kit.sheetOpen();
      if (!error || key !== 'instrument') changed(key === 'instrument');
      if (!sheet) return true;
      if (!kit.sheetOpen()) openSheet(); // the page was drawn again
      $('.fb-set').innerHTML = settingsHtml(error);
      $(`[data-set=${key}]`).focus();
      return true;
    },

    dispose() {
      gone = true;
      timers.forEach(clearTimeout);
      document.removeEventListener('keydown', onKey);
      audio?.close().catch(() => {});
    },
  };

  const settingsHtml = (error = '') => `${fieldsHtml(kit.state, kit.settings, true)}<div class="ui-err">${escapeHtml(error)}</div>`;

  function openSheet() {
    quiet();
    kit.hush();
    $('.fb').insertAdjacentHTML('beforeend', sheetHtml('Settings', `<div class="fb-set">${settingsHtml()}</div>`));
    $('[data-close]').focus();
  }

  function closeSheet() {
    $('[data-sheet-back]')?.remove();
    $('[data-sheet]').focus();
  }

  function onKey(ev) { if (ev.key === 'Escape' && kit.sheetOpen()) closeSheet(); }
  document.addEventListener('keydown', onKey);
  return kit;
}

