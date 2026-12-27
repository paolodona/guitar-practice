/**
 * scales.js — where a scale's notes are on a neck, for the Scales page. Pure.
 *
 * A shape is not a stored diagram: it is the scale climbing from one of its notes on the low
 * string, with two notes on each string (pentatonic) or three (the seven modes, harmonic minor). Shape 1 starts on
 * the root, shape 2 on the next note of the scale, and so on, for every scale alike.
 */

/** The open strings, lowest first, of the neck used when none is given: a guitar's. */
const GUITAR = [40, 45, 50, 55, 59, 64];
const LAST_FRET = 19;
const FLAT = '\u266d';
const SHARP = '\u266f';

const scale = (name, group, steps, degrees) => ({
  name, group, steps, degrees: degrees.split(' '), perString: steps.length === 5 ? 2 : 3,
});
const PENTATONIC = 'Pentatonic';
const MODES = 'Three notes a string';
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
  'harmonic-minor': scale('Harmonic minor', MODES, [0, 2, 3, 5, 7, 8, 11], `1 2 ${b}3 4 5 ${b}6 7`),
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
export function shape(id, key, n, open = GUITAR) {
  const { steps, perString } = SCALES[id];
  const start = steps[n - 1];
  const first = (((key + start - open[0]) % 12) + 12) % 12;
  const notes = [];
  for (let i = 0; i < open.length * perString; i++) {
    const at = n - 1 + i;
    const string = Math.floor(i / perString);
    const pitch = open[0] + first + steps[at % steps.length] - start + 12 * Math.floor(at / steps.length);
    notes.push({ string, fret: pitch - open[string], degree: at % steps.length });
  }
  const up = notes.some((p) => p.fret < 1) ? 12 : 0;
  return notes.map((p) => ({ ...p, fret: p.fret + up }));
}

/** Every place on the neck the scale has a note. */
export function everyNote(id, key, open = GUITAR) {
  return open.flatMap((low, string) => Array.from({ length: LAST_FRET + 1 }, (_, fret) => ({
    string, fret, degree: SCALES[id].steps.indexOf((((low + fret - key) % 12) + 12) % 12),
  }))).filter((p) => p.degree >= 0);
}

/**
 * Shapes *ns* together, each place once. A shape repeats every 12 frets, so each is put where they
 * sit closest together (4 and 5 of A minor pentatonic at frets 12 to 17, not 12 and 3); among
 * equals, without open strings, then lowest.
 */
export function shapes(id, key, ns, open = GUITAR) {
  let sets = [[]];
  for (const n of ns) {
    const at = shape(id, key, n, open);
    const places = [-12, 0, 12].map((up) => at.map((p) => ({ ...p, fret: p.fret + up })))
      .filter((notes) => notes.every((p) => p.fret >= 0 && p.fret <= LAST_FRET));
    sets = sets.flatMap((set) => places.map((notes) => [...set, ...notes]));
  }
  const cost = (set) => {
    const frets = set.map((p) => p.fret);
    const low = Math.min(...frets);
    return (Math.max(...frets) - low) * 1000 + (low === 0 ? 100 : low);
  };
  const best = sets.reduce((a, b) => (cost(b) < cost(a) ? b : a));
  return [...new Map(best.map((p) => [`${p.string}.${p.fret}`, p])).values()];
}

/** What to show: the shapes and strings picked, where an empty list means all of them. */
export function notesFor(id, key, ns, strings, open = GUITAR) {
  const all = ns.length ? shapes(id, key, ns, open) : everyNote(id, key, open);
  return strings.length ? all.filter((p) => strings.includes(p.string)) : all;
}

/** Tap one of *count* things: added, or taken away again. All of them, or none, is "all": []. */
export function toggled(list, item, count) {
  const next = list.includes(item) ? list.filter((x) => x !== item) : [...list, item].sort((x, y) => x - y);
  return next.length === count ? [] : next;
}

/** The notes as one climb and back down: each pitch once, at the place nearest the last one, so
 * it goes along a string for as long as there are notes there. */
export function runOf(notes, open = GUITAR) {
  const pitch = (p) => open[p.string] + p.fret;
  const up = [];
  for (const at of [...new Set(notes.map(pitch))].sort((x, y) => x - y)) {
    const last = up.at(-1);
    const far = (p) => (last ? Math.abs(p.fret - last.fret) + 2 * Math.abs(p.string - last.string) : p.fret);
    up.push(notes.filter((p) => pitch(p) === at).reduce((x, y) => (far(y) < far(x) ? y : x)));
  }
  return [...up, ...up.slice(0, -1).reverse()];
}
