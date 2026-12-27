/**
 * instrument.js — which instrument I am holding and how it is tuned: one setting, shared by the
 * fretboard trainer and the Scales page, and the sheet both show it in.
 *
 * The necks themselves (strings, open notes, last frets) are `woodshed.fretboard.INSTRUMENTS` on
 * the server, and arrive in `GET /fretboard` for the instrument chosen here.
 */

import { get, put } from './app.js';
import { escapeHtml } from './ui.js';

const FLAT_NAMES = ['C', 'D\u266d', 'D', 'E\u266d', 'E', 'F', 'G\u266d', 'G', 'A\u266d', 'A', 'B\u266d', 'B'];

/** Semitones each string sounds from standard, lowest first. */
export function offsetsOf(state, settings) {
  return state.tunings[settings.tuning] ?? state.strings.map(() => 0);
}

/** *follows*: this page puts a dropped string's notes where they sound; the trainer does not. */
export function tuningText(state, settings, follows = false) {
  const moved = offsetsOf(state, settings);
  if (moved.every((n) => n === 0)) return 'Notes sound as they are named.';
  const dropped = follows && moved.some((n) => n !== moved.at(-1));
  return `Names stay standard${dropped ? ', except on the dropped string' : ''}. Your open strings sound ${state.strings.map((s, i) => FLAT_NAMES[(s.open + moved[i]) % 12]).join(' ')}.`;
}

export function sheetHtml(title, body) {
  return `<div class="ui-sheet-back" data-sheet-back><div class="ui-sheet fb-sheet" role="dialog" aria-modal="true" aria-label="${title}">
      <div class="ui-sheet-head"><span>${title}</span><button type="button" class="ui-btn ui-btn--ghost" data-close>Done</button></div>
      <div class="ui-sheet-body">${body}</div></div></div>`;
}

export function fieldsHtml(state, settings, follows = false) {
  const option = (value, name, chosen) => `<option value="${escapeHtml(value)}"${value === chosen ? ' selected' : ''}>${escapeHtml(name)}</option>`;
  return `<label>Instrument<select class="ui-field" data-set="instrument">${Object.entries(state.instruments).map(([id, name]) => option(id, name, state.instrument)).join('')}</select></label>
      <label>Tuned to<select class="ui-field" data-set="tuning">${Object.keys(state.tunings).map((t) => option(t, t, settings.tuning)).join('')}</select></label>
      <p class="ui-sub" data-tuning-text>${tuningText(state, settings, follows)}</p>`;
}

/**
 * Change one setting, here and on the server. Another instrument is another neck, so that one is
 * only changed once its neck has arrived; anything else holds for now even if it cannot be saved.
 * @returns {Promise<{state: object, error: string}>}
 */
export async function changeSetting(state, settings, key, value) {
  const before = settings[key];
  settings[key] = value;
  try {
    await put('/me/settings', { fretboard: settings });
    return { state: key === 'instrument' ? await get(`/fretboard?instrument=${value}`) : state, error: '' };
  } catch (err) {
    if (key === 'instrument') settings[key] = before;
    return { state, error: `${key === 'instrument' ? 'Not changed' : 'Used for now, but not saved'}: ${err.message}` };
  }
}
