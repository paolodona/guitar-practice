/**
 * neck.js — the drawn guitar neck and its plain tone, shared by the fretboard trainer and the
 * Scales page. css/fretboard.css turns each cell's --s (string, 0 the lowest) and --f (column)
 * into a place on the grid.
 */

const MARKED = new Set([3, 5, 7, 9, 12, 15, 17, 19]);
const SHORT = ['E', 'A', 'D', 'G', 'B', 'e'];
export const TONE_S = 0.6;

/** One place's class and style attributes; *from* is the first fret drawn. */
export function cellAttrs(p, cls = '', from = 0) {
  return `class="fb-cell${p.fret ? '' : ' fb-cell--open'}${cls}" style="--s:${p.string};--f:${p.fret - from}"`;
}

/** Frets *from* to *to*, the strings in *off* faint; `cell({string, fret})` draws a place, or returns '' for an empty one. */
export function neckHtml({ cls = '', from = 0, to, cell, off = [] }) {
  const frets = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const labels = frets.map((f) => `<div class="fb-fret${MARKED.has(f) ? ' fb-fret--marked' : ''}" style="--f:${f - from}">${f}</div>`).join('');
  const names = SHORT.map((n, s) => `<div class="fb-string${off.includes(s) ? ' fb-off' : ''}" style="--s:${s}">${n}</div>`).join('');
  const cells = SHORT.map((_, string) => frets.map((fret) => cell({ string, fret })
    || `<div ${cellAttrs({ string, fret }, off.includes(string) ? ' fb-off' : '', from)}></div>`).join('')).join('');
  const turn = frets.length > 8 && !/--flat/.test(cls)
    ? '<p class="fb-turn ui-sub">Swipe along the neck, or turn the phone to see all of it.</p>' : '';
  return `<div class="fb-neck ${cls}" style="--frets:${frets.length}">${names}${labels}${cells}</div>${turn}`;
}

export function playTone(ctx, midi) {
  const t = ctx.currentTime;
  const gain = ctx.createGain();
  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.35, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + TONE_S);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + TONE_S);
}
