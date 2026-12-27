/**
 * scales.js — where a scale's notes are on a six-string neck, for the Scales page. Pure.
 *
 * A shape is not a stored diagram: it is the scale climbing from one of its notes on the low
 * string, with two notes on each string (pentatonic) or three (the seven modes). Shape 1 starts on
 * the root, shape 2 on the next note of the scale, and so on, for every scale alike.
 */

export const OPEN = [40, 45, 50, 55, 59, 64];
const LAST_FRET = 19;
const FLAT = '\u266d';
const SHARP = '\u266f';

const scale = (name, group, steps, degrees) => ({
  name, group, steps, degrees: degrees.split(' '), perString: steps.length === 5 ? 2 : 3,
});
const PENTATONIC = 'Pentatonic';
const MODES = 'Modes, three notes a string';
const b = FLAT;

/** `steps` are semitones above the root. */
export const SCALES = {
  'minor-pentatonic': scale('Minor pentatonic', PENTATONIC, [0, 3, 5, 7, 10], `1 ${b}3 4 5 ${b}7`),
  'major-pentatonic': scale('Major pentatonic', PENTATONIC, [0, 2, 4, 7, 9], '1 2 3 5 6'),
  major: scale('Major (Ionian)', MODES, [0, 2, 4, 5, 7, 9, 11], '1 2 3 4 5 6 7'),
  dorian: scale('Dorian', MODES, [0, 2, 3, 5, 7, 9, 10], `1 2 ${b}3 4 5 6 ${b}7`),
  phrygian: scale('Phrygian', MODES, [0, 1, 3, 5, 7, 8, 10], `1 ${b}2 ${b}3 4 5 ${b}6 ${b}7`),
  lydian: scale('Lydian', MODES, [0, 2, 4, 6, 7, 9, 11], `1 2 3 ${SHARP}4 5 6 7`),
  mixolydian: scale('Mixolydian', MODES, [0, 2, 4, 5, 7, 9, 10], `1 2 3 4 5 6 ${b}7`),
  minor: scale('Natural minor (Aeolian)', MODES, [0, 2, 3, 5, 7, 8, 10], `1 2 ${b}3 4 5 ${b}6 ${b}7`),
  locrian: scale('Locrian', MODES, [0, 1, 3, 5, 6, 8, 10], `1 ${b}2 ${b}3 4 ${b}5 ${b}6 ${b}7`),
};

const LETTERS = 'CDEFGAB';
const NATURAL = [0, 2, 4, 5, 7, 9, 11];

/** The scale's note names in *key* (0 = C), a letter for each degree, in the spelling with the
 * fewest sharps or flats. */
export function spell(id, key) {
  const { steps, degrees } = SCALES[id];
  let best = null;
  for (let first = 0; first < 7; first++) {
    let cost = 0;
    const names = steps.map((step, i) => {
      const letter = (first + Number(degrees[i].at(-1)) - 1) % 7;
      const off = ((key + step - NATURAL[letter] + 18) % 12) - 6;
      cost += Math.abs(off) > 1 ? 100 : Math.abs(off);
      return LETTERS[letter] + (off > 0 ? SHARP : FLAT).repeat(Math.abs(off));
    });
    if (!best || cost < best.cost) best = { cost, names };
  }
  return best.names;
}

export function keyName(id, key) { return spell(id, key)[0]; }

/** Shape *n* (from 1), lowest note first: `{string, fret, degree}`. As low on the neck as
 * it goes without an open string, so that it is the movable shape. */
export function shape(id, key, n) {
  const { steps, perString } = SCALES[id];
  const start = steps[n - 1];
  const first = (((key + start - OPEN[0]) % 12) + 12) % 12;
  const notes = [];
  for (let i = 0; i < OPEN.length * perString; i++) {
    const at = n - 1 + i;
    const string = Math.floor(i / perString);
    const pitch = OPEN[0] + first + steps[at % steps.length] - start + 12 * Math.floor(at / steps.length);
    notes.push({ string, fret: pitch - OPEN[string], degree: at % steps.length });
  }
  const up = notes.some((p) => p.fret < 1) ? 12 : 0;
  return notes.map((p) => ({ ...p, fret: p.fret + up }));
}

/** Every place on the neck the scale has a note. */
export function everyNote(id, key) {
  return OPEN.flatMap((open, string) => Array.from({ length: LAST_FRET + 1 }, (_, fret) => ({
    string, fret, degree: SCALES[id].steps.indexOf((((open + fret - key) % 12) + 12) % 12),
  }))).filter((p) => p.degree >= 0);
}

/** Up and back down, the top note once. */
export function runOf(notes) { return [...notes, ...notes.slice(0, -1).reverse()]; }
