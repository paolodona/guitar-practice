/**
 * neck.js — the drawn neck of a guitar or bass and its notes' sound, shared by the fretboard trainer and the
 * Scales page. css/fretboard.css turns each cell's --s (string, 0 the lowest) and --f (column)
 * into a place on the grid.
 */

const MARKED = new Set([3, 5, 7, 9, 12, 15, 17, 19, 21, 24]);
export const TONE_S = 0.6; // called, or one of a run
export const TAP_S = 2; // tapped on the neck: let it ring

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

/* The notes are recordings (vendor/README.md), one a note, never shifted in pitch. */
const RECORDED = { guitar: [33, 86], bass: [21, 72] };
const LEVEL = 3; // they peak near -18 dB
const files = new Map(); // url -> its bytes
const notes = new Map(); // url -> decoded

export function sampleUrl(midi, bass = false) {
  const [lowest, highest] = RECORDED[bass ? 'bass' : 'guitar'];
  if (midi < lowest || midi > highest) return null;
  return new URL(`./vendor/notes/${bass ? 'bass' : 'guitar'}/${midi}.mp3`, import.meta.url);
}

/** *make*'s promise for *url*, kept; a failure is forgotten, to be tried again next time. */
function kept(map, url, make) {
  if (!map.has(url.href)) {
    map.set(url.href, make().catch(() => { map.delete(url.href); return null; }));
  }
  return map.get(url.href);
}

const bytesOf = (url) => kept(files, url, async () => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  return res.arrayBuffer();
});

const decoded = (ctx, url) => kept(notes, url, async () => {
  const bytes = await bytesOf(url);
  return ctx.decodeAudioData(bytes.slice(0)); // decoding empties what it is given
});

/** Fetch every note of the instrument in the background, so none is late the first time. */
export function preload(bass = false) {
  const [lowest, highest] = RECORDED[bass ? 'bass' : 'guitar'];
  for (let midi = lowest; midi <= highest; midi++) bytesOf(sampleUrl(midi, bass));
}

/** Play one note for *seconds* into *out*; the plain tone when there is no recording of it.
 * Resolves once it has started. */
export async function playTone(ctx, midi, { bass = false, seconds = TONE_S, out = ctx.destination } = {}) {
  const url = sampleUrl(midi, bass);
  const buffer = url && await decoded(ctx, url);
  const t = ctx.currentTime;
  const gain = ctx.createGain();
  let source;
  if (buffer) {
    source = ctx.createBufferSource();
    source.buffer = buffer;
    gain.gain.setValueAtTime(LEVEL, t);
    gain.gain.setValueAtTime(LEVEL, t + seconds - 0.2);
    gain.gain.linearRampToValueAtTime(0.0001, t + seconds);
  } else {
    source = ctx.createOscillator();
    // a bass's low notes are below what a phone's speaker can make: it needs the overtones
    source.type = midi < 40 ? 'sawtooth' : 'triangle';
    source.frequency.value = 440 * 2 ** ((midi - 69) / 12);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
  }
  source.connect(gain).connect(out);
  source.start(t);
  source.stop(t + seconds);
}
