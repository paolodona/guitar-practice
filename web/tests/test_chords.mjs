// web/tests/test_chords.mjs — Finder's and Triads' maths, against the spreadsheet they come from
// and the shapes every player knows.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchRoute, normalizeCapabilities } from '../app.js';
import {
  chordName, chordsOf, deciding, FITTING, fitting, homeOf, keysWith, notesIn, scaleTitle, spellChord, tonesOf, triadAt, triadOf, TRIADS,
} from '../chords.js';
import { SCALES } from '../scales.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const [C, Cs, D, , E, F, , G, , A, Bb, B] = Array.from({ length: 12 }, (_, i) => i);
const GUITAR = [40, 45, 50, 55, 59, 64];

test('E G B is Em, and five scales have it, E minor first', () => {
  assert.equal(chordName(triadOf([E, G, B])), 'Em');
  assert.deepEqual(fitting([E, G, B], E), ['minor', 'minor-pentatonic', 'dorian', 'harmonic-minor', 'phrygian']);
  assert.deepEqual(deciding([E, G, B], E, fitting([E, G, B], E)), [C, Cs]);
  assert.deepEqual(fitting([E, G, B, Cs], E), ['dorian']);
});

test('the spreadsheet\u2019s own example: E B A C\u266f fits E major, Mixolydian and Dorian', () => {
  assert.equal(homeOf([E, B, A, Cs]), E);
  assert.deepEqual(fitting([E, B, A, Cs], E), ['major', 'mixolydian', 'dorian']);
});

test('home is the first note, unless the notes are a chord', () => {
  assert.equal(homeOf([B, E, G]), E);
  assert.equal(homeOf([G, Bb, E]), E, 'Edim');
  assert.equal(homeOf([G, B, 3]), G, 'an augmented chord has no one root: the first');
  assert.equal(homeOf([B, E, A]), B);
  assert.equal(homeOf([]), null);
});

test('nothing fits: the scales that miss one note, and none at all for every note', () => {
  assert.deepEqual(fitting([C, Cs, D, 3], C), []);
  assert.ok(fitting([C, Cs, D, 3], C, 1).includes('minor'));
  const all = Array.from({ length: 12 }, (_, i) => i);
  assert.deepEqual([...fitting(all, C), ...fitting(all, C, 1)], []);
});

test('a deciding pair splits what is left, whatever the notes', () => {
  for (let x = 0; x < 12; x++) {
    for (let y = 0; y < 12; y++) {
      const notes = [...new Set([C, x, y])];
      const ids = fitting(notes, C);
      const pair = deciding(notes, C, ids);
      for (const n of pair) {
        const left = fitting([...notes, n], C).filter((id) => SCALES[id].steps.length === 7);
        assert.ok(left.length > 0 && left.length < ids.filter((id) => SCALES[id].steps.length === 7).length);
      }
    }
  }
});

test('the chords of a key, spelled for it', () => {
  const names = (id, key) => chordsOf(id, key).map((c) => c.name).join(' ');
  assert.equal(names('major', E), 'E F\u266fm G\u266fm A B C\u266fm D\u266fdim');
  assert.equal(names('minor', E), 'Em F\u266fdim G Am Bm C D');
  assert.equal(names('harmonic-minor', A), 'Am Bdim Caug Dm E F G\u266fdim');
  assert.equal(names('minor-pentatonic', E), 'Em G');
  assert.equal(chordsOf('minor', E).map((c) => c.numeral).join(' '), 'i ii\u00b0 III iv v VI VII');
  for (const id of FITTING) {
    for (let key = 0; key < 12; key++) {
      const chords = chordsOf(id, key);
      if (SCALES[id].steps.length === 7) assert.equal(chords.length, 7, id);
      for (const c of chords) assert.ok(tonesOf(c).every((n) => notesIn(id, key).includes(n)));
    }
  }
});

test('every scale on the Scales page can be found', () => {
  assert.deepEqual([...FITTING].sort(), Object.keys(SCALES).sort());
  assert.equal(scaleTitle('minor', E), 'E minor');
  assert.equal(scaleTitle('major', Bb), 'B\u266d major');
  assert.equal(scaleTitle('harmonic-minor', E), 'E harmonic minor');
  assert.equal(scaleTitle('dorian', E), 'E Dorian');
});

test('a triad\u2019s notes, a third and a third apart by letter', () => {
  assert.deepEqual(spellChord({ root: G, type: 'aug' }), ['G', 'B', 'D\u266f']);
  assert.deepEqual(spellChord({ root: B, type: 'dim' }), ['B', 'D', 'F']);
  for (const type of Object.keys(TRIADS)) {
    for (let root = 0; root < 12; root++) {
      const at = spellChord({ root, type }).map((n) => 'CDEFGAB'.indexOf(n[0]));
      assert.deepEqual([(at[1] - at[0] + 7) % 7, (at[2] - at[1] + 7) % 7], [2, 2], `${root} ${type}`);
    }
  }
});

test('Em belongs to six keys', () => {
  assert.deepEqual(keysWith({ root: E, type: 'minor' }).map(({ id, key }) => scaleTitle(id, key)),
    ['C major', 'D major', 'G major', 'E minor', 'A minor', 'B minor']);
  assert.deepEqual(keysWith({ root: C, type: 'aug' }), []);
});

test('triad shapes, the three in the spreadsheet among them', () => {
  const frets = (c, low, inv, open = GUITAR) => triadAt(c, low, inv, open).map((p) => p.fret).join(' ');
  const major = (root) => ({ root, type: 'major' });
  assert.equal(frets(major(A), 0, 0), '5 4 2'); // 1 on E, 3 on A, 5 on D
  assert.equal(frets(major(D), 1, 0), '5 4 2');
  assert.equal(frets(major(C), 3, 0), '5 5 3'); // 1 on G, 3 on B, 5 on e
  assert.equal(frets({ root: C, type: 'minor' }, 3, 0), '5 4 3');
  assert.equal(frets(major(D), 3, 2), '2 3 2', 'the open D');
  assert.equal(frets(major(F), 3, 1), '2 1 1', 'the top of an F barre');
  assert.equal(frets(major(E), 0, 0, [38, 45, 50, 55, 59, 64]), '14 11 9', 'the low string dropped to D');
});

test('every triad fits every neck, lowest note first', () => {
  const necks = [GUITAR, [38, 45, 50, 55, 59, 64], [28, 33, 38, 43], [23, 28, 33, 38, 43], [23, 28, 33, 38, 43, 48], [23, 26, 33, 38, 43]];
  for (const open of necks) {
    for (const type of Object.keys(TRIADS)) {
      for (let root = 0; root < 12; root++) {
        for (let low = 0; low + 3 <= open.length; low++) {
          for (let inv = 0; inv < 3; inv++) {
            const places = triadAt({ root, type }, low, inv, open);
            const pitch = places.map((p) => open[p.string] + p.fret);
            assert.ok(places.every((p) => p.fret >= 0 && p.fret <= 19), `${open} ${type} ${root}: ${places.map((p) => p.fret)}`);
            assert.ok(pitch[0] < pitch[1] && pitch[1] < pitch[2] && pitch[2] - pitch[0] < 12);
            assert.deepEqual(places.map((p, i) => pitch[i] % 12), places.map((p) => tonesOf({ root, type })[p.tone]));
          }
        }
      }
    }
  }
});

test('the pages are routes, linked from the dashboard and from each other', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  for (const page of ['fretboard', 'scales', 'triads', 'finder']) {
    assert.ok(matchRoute(`#/${page}`, normalizeCapabilities(null)), page);
    assert.ok(read('../tools.js').includes(`['${page}'`), page);
  }
  assert.match(read('../screens/dashboard.js'), /TOOLS\.map/);
});

if (failures) process.exitCode = 1;
