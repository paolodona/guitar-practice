/**
 * neck.js — the drawn neck of a guitar or bass and its plain tone, shared by the fretboard trainer and the
 * Scales page. css/fretboard.css turns each cell's --s (string, 0 the lowest) and --f (column)
 * into a place on the grid.
 */

const MARKED = new Set([3, 5, 7, 9, 12, 15, 17, 19, 21, 24]);
export const TONE_S = 0.6;

/** A marked fret's inlay: one dot, two at the octaves. --row is the upper of the two string rows
 * whose shared line the dot sits on, so a note on a string never covers it. */
function inlays(fret, column, count) {
  const mid = Math.floor(count / 2);
  const rows = fret % 12 ? [mid] : [mid - 1, count - mid + 1];
  return rows.map((row) => `<i class="fb-inlay" style="--f:${column};--row:${row}" aria-hidden="true"></i>`).join('');
}

/** One place's class and style attributes; *from* is the first fret drawn. */
export function cellAttrs(p, cls = '', from = 0) {
  return `class="fb-cell${p.fret ? '' : ' fb-cell--open'}${cls}" style="--s:${p.string};--f:${p.fret - from}"`;
}

/** Frets *from* to *to*, the strings in *off* faint; *strings* is the server's list,
 * lowest first; `cell({string, fret})` draws a place, or returns '' for an empty one. */
export function neckHtml({ strings, cls = '', from = 0, to, cell, off = [] }) {
  const frets = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const labels = frets.map((f) => `<div class="fb-fret${MARKED.has(f) ? ' fb-fret--marked' : ''}" style="--f:${f - from}">${f}</div>`).join('');
  const names = strings.map(({ short }, s) => `<div class="fb-string${off.includes(s) ? ' fb-off' : ''}" style="--s:${s}">${short}</div>`).join('');
  // drawn before the cells, so the strings and the notes paint over them
  const dots = frets.map((f) => (MARKED.has(f) ? inlays(f, f - from, strings.length) : '')).join('');
  const cells = strings.map((_, string) => frets.map((fret) => cell({ string, fret })
    || `<div ${cellAttrs({ string, fret }, off.includes(string) ? ' fb-off' : '', from)}></div>`).join('')).join('');
  const turn = frets.length > 8 && !/--flat/.test(cls)
    ? '<p class="fb-turn ui-sub">Swipe along the neck, or turn the phone to see all of it.</p>' : '';
  return `<div class="fb-neck ${cls}" style="--frets:${frets.length};--strings:${strings.length};--gauge:${strings[0].open < 40 ? 5 : 3.4}px">${names}${labels}${dots}${cells}</div>${turn}`;
}

export function playTone(ctx, midi) {
  const t = ctx.currentTime;
  const gain = ctx.createGain();
  const osc = ctx.createOscillator();
  // a bass's low notes are below what a phone's speaker can make: it needs the overtones
  osc.type = midi < 40 ? 'sawtooth' : 'triangle';
  osc.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.35, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + TONE_S);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + TONE_S);
}
