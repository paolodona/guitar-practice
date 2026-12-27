// web/tests/test_scales.mjs — scale shapes against the ones every player knows, and every shape in
// every key against the neck it has to fit on.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchRoute, normalizeCapabilities } from '../app.js';
import { OPEN, SCALES, everyNote, keyName, runOf, shape, spell } from '../scales.js';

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

test('the page is a route, linked from the dashboard title', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.ok(matchRoute('#/scales', normalizeCapabilities(null)));
  assert.match(read('../screens/dashboard.js'), /href="#\/scales"/);
});

if (failures) process.exitCode = 1;
