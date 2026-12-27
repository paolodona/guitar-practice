// web/tests/test_scales.mjs — scale shapes against the ones every player knows, and every shape in
// every key against the neck it has to fit on.
import assert from 'node:assert/strict';
import { SCALES, everyNote, keyName, notesFor, runOf, shape, shapes, spell, toggled } from '../scales.js';

const OPEN = [40, 45, 50, 55, 59, 64];
let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const frets = (notes) => OPEN.map((_, s) => notes.filter((n) => n.string === s).map((n) => n.fret).join(' '));
const A = 9; const G = 7; const C = 0;

test('A minor pentatonic, the five boxes', () => {
  const box = (n) => frets(shape('minor-pentatonic', A, n));
  assert.deepEqual(box(1), ['5 8', '5 7', '5 7', '5 7', '5 8', '5 8']);
  assert.deepEqual(box(2), ['8 10', '7 10', '7 10', '7 9', '8 10', '8 10']);
  assert.deepEqual(box(3), ['10 12', '10 12', '10 12', '9 12', '10 13', '10 12']);
  assert.deepEqual(box(4), ['12 15', '12 15', '12 14', '12 14', '13 15', '12 15']);
  assert.deepEqual(box(5), ['3 5', '3 5', '2 5', '2 5', '3 5', '3 5']);
});

test('G major, three notes a string, starting on the root', () => {
  assert.deepEqual(frets(shape('major', G, 1)), ['3 5 7', '3 5 7', '4 5 7', '4 5 7', '5 7 8', '5 7 8']);
});

test('modes of one key are the same notes and the same shapes, from another root', () => {
  // D dorian's shape 1 is C major's shape 2
  assert.deepEqual(frets(shape('dorian', 2, 1)), frets(shape('major', C, 2)));
  assert.deepEqual(new Set(spell('dorian', 2)), new Set(spell('major', C)));
});

test('every shape of every scale in every key fits the neck, keeps its notes a string, and is in the scale', () => {
  for (const [id, s] of Object.entries(SCALES)) {
    for (let key = 0; key < 12; key++) {
      for (let n = 1; n <= s.steps.length; n++) {
        const notes = shape(id, key, n);
        const where = `${id} ${key} shape ${n}`;
        assert.equal(notes.length, 6 * s.perString, where);
        for (const p of notes) {
          assert.ok(p.fret >= 1 && p.fret <= 19, `${where}: fret ${p.fret}`);
          assert.equal((OPEN[p.string] + p.fret - key + 120) % 12, s.steps[p.degree], where);
        }
        const pitches = notes.map((p) => OPEN[p.string] + p.fret);
        assert.deepEqual(pitches, [...pitches].sort((a, b) => a - b), `${where} climbs`);
      }
    }
  }
});

test('names use each letter once, with the simpler spelling of the key', () => {
  assert.deepEqual(spell('major', 5), ['F', 'G', 'A', 'B\u266d', 'C', 'D', 'E']);
  assert.deepEqual(spell('dorian', 0), ['C', 'D', 'E\u266d', 'F', 'G', 'A', 'B\u266d']);
  assert.deepEqual(spell('minor-pentatonic', 0), ['C', 'E\u266d', 'F', 'G', 'B\u266d']);
  assert.equal(keyName('major', 1), 'D\u266d');
  assert.equal(keyName('minor', 1), 'C\u266f');
  for (const id of Object.keys(SCALES)) {
    for (let key = 0; key < 12; key++) {
      const names = spell(id, key);
      assert.equal(new Set(names.map((n) => n[0])).size, names.length, `${id} ${key}: ${names}`);
      assert.ok(names.every((n) => n.length <= 2), `${id} ${key}: ${names}`);
    }
  }
});

test('the whole neck has every scale note, and a run goes up and back without repeating the top', () => {
  assert.equal(everyNote('minor-pentatonic', A).filter((n) => n.degree === 0 && n.string === 0).length, 2); // frets 5, 17
  const run = runOf(shape('minor-pentatonic', A, 1));
  assert.equal(run.length, 23);
  assert.deepEqual(run[0], run[22]);
});

test('positions together sit side by side, wherever the numbering wraps', () => {
  const span = (notes) => [Math.min(...notes.map((n) => n.fret)), Math.max(...notes.map((n) => n.fret))];
  assert.deepEqual(span(shapes('minor-pentatonic', A, [1, 2])), [5, 10]);
  assert.deepEqual(span(shapes('minor-pentatonic', A, [4, 5])), [12, 17]);
  assert.equal(shapes('minor-pentatonic', A, [1, 2]).length, 18); // they share one note a string
  for (const [id, s] of Object.entries(SCALES)) {
    for (let key = 0; key < 12; key++) {
      for (let n = 1; n <= s.steps.length; n++) {
        const [low, high] = span(shapes(id, key, [n, (n % s.steps.length) + 1]));
        assert.ok(low >= 0 && high <= 19 && high - low <= 9, `${id} ${key} ${n}: ${low} to ${high}`);
      }
      assert.ok(shapes(id, key, s.steps.map((_, i) => i + 1)).length, `${id} ${key}: all fit`);
    }
  }
});

test('two strings, along the whole neck, played along each string', () => {
  const notes = notesFor('minor-pentatonic', A, [], [2, 3]);
  assert.deepEqual([...new Set(notes.map((n) => n.string))], [2, 3]);
  const run = runOf(notes);
  const up = run.slice(0, (run.length + 1) / 2);
  assert.deepEqual([up[0].string, up[0].fret, up.at(-1).string], [2, 0, 3]);
  assert.equal(up.filter((n, i) => i && n.string !== up[i - 1].string).length, 1, 'changes string once');
});

test('chips add up, and all or none of them is All', () => {
  assert.deepEqual(toggled([], 3, 6), [3]);
  assert.deepEqual(toggled([3], 2, 6), [2, 3]);
  assert.deepEqual(toggled([2], 2, 6), []);
  assert.deepEqual(toggled([1, 2, 3, 4], 5, 5), []);
});

const BASSES = { 4: [28, 33, 38, 43], 5: [23, 28, 33, 38, 43], 6: [23, 28, 33, 38, 43, 48] };
test('with the low string dropped a whole step, only its notes move, two frets up', () => {
  const drop = [38, 45, 50, 55, 59, 64];
  const box = shape('minor-pentatonic', A, 1, drop);
  assert.deepEqual(frets(box), ['7 10', '5 7', '5 7', '5 7', '5 8', '5 8']);
  assert.ok(everyNote('major', C, drop).some((p) => p.string === 0 && p.fret === 0), 'the open D');
  // and on a bass with a B below it, where the dropped string is the second
  for (const open of [drop, [26, 33, 38, 43], [23, 26, 33, 38, 43], [23, 26, 33, 38, 43, 48]]) {
    for (const [id, s] of Object.entries(SCALES)) {
      for (let key = 0; key < 12; key++) {
        for (let n = 1; n <= s.steps.length; n++) {
          const where = `${open} ${id} ${key} shape ${n}`;
          const notes = shape(id, key, n, open);
          for (const p of notes) {
            assert.ok(p.fret >= 1 && p.fret <= 19, `${where}: fret ${p.fret}`);
            assert.equal((open[p.string] + p.fret - key + 120) % 12, s.steps[p.degree], where);
          }
          const pair = shapes(id, key, [n, (n % s.steps.length) + 1], open).map((p) => p.fret);
          assert.ok(Math.max(...pair) - Math.min(...pair) <= 11, `${where} and the next: ${pair}`);
        }
      }
    }
  }
});

test('on a bass: a shape is the same climb over its own strings, and fits', () => {
  const box = shape('minor-pentatonic', A, 1, BASSES[4]);
  assert.deepEqual(BASSES[4].map((_, s) => box.filter((n) => n.string === s).map((n) => n.fret).join(' ')), ['5 8', '5 7', '5 7', '5 7']);
  for (const open of Object.values(BASSES)) {
    for (const [id, s] of Object.entries(SCALES)) {
      for (let key = 0; key < 12; key++) {
        for (let n = 1; n <= s.steps.length; n++) {
          const notes = shape(id, key, n, open);
          assert.equal(notes.length, open.length * s.perString);
          for (const p of notes) {
            assert.ok(p.fret >= 1 && p.fret <= 19, `${open.length} strings, ${id} ${key} shape ${n}: fret ${p.fret}`);
            assert.equal((open[p.string] + p.fret - key + 120) % 12, s.steps[p.degree]);
          }
          const pair = shapes(id, key, [n, (n % s.steps.length) + 1], open).map((p) => p.fret);
          assert.ok(Math.max(...pair) - Math.min(...pair) <= 9);
        }
      }
    }
  }
  assert.deepEqual([...new Set(notesFor('major', C, [], [3], BASSES[4]).map((n) => n.string))], [3]);
});

if (failures) process.exitCode = 1;
