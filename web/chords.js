/**
 * chords.js — which scales hold some notes, which chords a scale has, and where a triad lies on the
 * neck: the maths of Finder and Triads. Pure. Notes are 0 to 11 from C.
 */

import { keyName, SCALES, spell } from './scales.js';

/** The notes as buttons, before any key says how to spell them. */
export const NOTES = ['C', 'C\u266f', 'D', 'E\u266d', 'E', 'F', 'F\u266f', 'G', 'A\u266d', 'A', 'B\u266d', 'B'];

/** Commonest first, so that the likeliest answer is on top. */
export const FITTING = ['major', 'minor', 'major-pentatonic', 'minor-pentatonic', 'mixolydian', 'dorian',
  'harmonic-minor', 'lydian', 'phrygian', 'locrian'];

/** `like` is the scale whose 1, 3 and 5 are the chord's, for its spelling. */
export const TRIADS = {
  major: { name: 'Major', tones: [0, 4, 7], suffix: '', like: 'major', degrees: ['1', '3', '5'] },
  minor: { name: 'Minor', tones: [0, 3, 7], suffix: 'm', like: 'minor', degrees: ['1', '\u266d3', '5'] },
  dim: { name: 'Diminished', tones: [0, 3, 6], suffix: 'dim', like: 'locrian', degrees: ['1', '\u266d3', '\u266d5'] },
  aug: { name: 'Augmented', tones: [0, 4, 8], suffix: 'aug', like: 'major', degrees: ['1', '3', '\u266f5'] },
};

/** By degree, for a scale of seven notes. */
export const PROGRESSIONS = [[1, 4, 5], [1, 5, 6, 4], [2, 5, 1]];

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
const mod = (n) => ((n % 12) + 12) % 12;
const has = (list, all) => all.every((n) => list.includes(n));

export const notesIn = (id, key) => SCALES[id].steps.map((s) => mod(key + s));
export const tonesOf = ({ root, type }) => TRIADS[type].tones.map((t) => mod(root + t));
export const chordName = ({ root, type }) => keyName(TRIADS[type].like, root) + TRIADS[type].suffix;

/** A scale's name in running text: "E harmonic minor". */
export function scaleTitle(id, key) {
  const name = SCALES[id].name.replace(/ \(.*|Natural /g, '');
  return `${keyName(id, key)} ${/major|minor/i.test(name) ? name.toLowerCase() : name}`;
}

/** The triad's note names, root first. */
export function spellChord({ root, type }) {
  const names = spell(TRIADS[type].like, root);
  const fifth = names[4];
  return [names[0], names[2], type !== 'aug' ? fifth : fifth.endsWith('\u266d') ? fifth.slice(0, -1) : `${fifth}\u266f`];
}

/** The triad that three notes are, or undefined. */
export function triadOf(notes) {
  if (notes.length !== 3) return undefined;
  return notes.flatMap((root) => Object.keys(TRIADS).map((type) => ({ root, type }))).find((c) => has(notes, tonesOf(c)));
}

/** Where the notes sit until I say otherwise: on their chord's root if they are one, else the first. */
export const homeOf = (notes) => triadOf(notes)?.root ?? notes[0] ?? null;

/** Scales from *home* that lack exactly *missing* of the notes. */
export function fitting(notes, home, missing = 0) {
  return FITTING.filter((id) => notes.filter((n) => !notesIn(id, home).includes(n)).length === missing);
}

/**
 * The two notes a semitone apart that best split the scales still standing: each of these scales
 * has one of them and not the other. [] when there are no such two.
 */
export function deciding(notes, home, ids) {
  const full = ids.filter((id) => SCALES[id].steps.length === 7).map((id) => notesIn(id, home));
  let best = { off: Infinity, pair: [] };
  for (let low = 0; low < 12; low++) {
    const pair = [low, mod(low + 1)];
    if (pair.some((n) => notes.includes(n)) || !full.every((s) => s.includes(pair[0]) !== s.includes(pair[1]))) continue;
    const count = full.filter((s) => s.includes(low)).length;
    const off = Math.abs(count - full.length / 2);
    if (count > 0 && count < full.length && off < best.off) best = { off, pair };
  }
  return best.pair;
}

/** The triads in a scale, spelled as the scale is: thirds stacked on each of seven notes, or for a
 * pentatonic the triads that are wholly inside it. */
export function chordsOf(id, key) {
  const { steps, degrees } = SCALES[id];
  const all = notesIn(id, key);
  const names = spell(id, key);
  return all.flatMap((root, i) => {
    const from = steps.length === 7 ? [0, 2, 4].map((n) => all[(i + n) % 7]) : all;
    const type = Object.keys(TRIADS).find((t) => has(from, tonesOf({ root, type: t })));
    if (!type) return [];
    const roman = ROMAN[Number(degrees[i].at(-1)) - 1];
    return [{ root, type, name: names[i] + TRIADS[type].suffix,
      numeral: (type === 'minor' || type === 'dim' ? roman.toLowerCase() : roman) + ({ dim: '\u00b0', aug: '+' }[type] ?? '') }];
  });
}

/** The major and natural minor keys a chord belongs to. */
export function keysWith(chord) {
  return ['major', 'minor'].flatMap((id) => NOTES.map((_, key) => ({ id, key })))
    .filter(({ id, key }) => has(notesIn(id, key), tonesOf(chord)));
}

/** A triad on three neighbouring strings from *low*, as low on the neck as it goes. *inversion* says
 * which note is lowest: 0 the root, 1 the third, 2 the fifth. `tone` is 0, 1 or 2 likewise. */
export function triadAt(chord, low, inversion, open) {
  const { tones } = TRIADS[chord.type];
  const up = [0, 1, 2].map((i) => tones[(inversion + i) % 3] + 12 * Math.floor((inversion + i) / 3));
  const first = open[low] + mod(chord.root + up[0] - open[low]);
  const places = up.map((t, i) => ({ string: low + i, fret: first + t - up[0] - open[low + i], tone: (inversion + i) % 3 }));
  const lift = places.some((p) => p.fret < 0) ? 12 : 0;
  return places.map((p) => ({ ...p, fret: p.fret + lift }));
}
