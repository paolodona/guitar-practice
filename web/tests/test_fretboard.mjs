// web/tests/test_fretboard.mjs — the fretboard trainer's round (web/fretboard.js) and how the
// page is reached. What a note's usual time IS lives in tests/test_fretboard.py.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { comeBack, judge, pacer, patience, pickRound, pool, ROUND, sayInTurn, slowest, sounding, spoken, warmingUp } from '../fretboard.js';
import { matchRoute, normalizeCapabilities } from '../app.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const OPEN = [40, 45, 50, 55, 59, 64];
const LAST = [15, 16, 17, 17, 18, 19];
const SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
/** A state like the server's, with every position answered as *known(p)* says. */
function stateAt(stage, known = () => ({})) {
  const positions = [];
  OPEN.forEach((open, string) => {
    for (let fret = 0; fret <= LAST[string]; fret++) {
      const midi = open + fret;
      const natural = SHARP[midi % 12].length === 1;
      const p = { string, fret, midi, sharp: SHARP[midi % 12], flat: FLAT[midi % 12],
        stage: fret <= 5 ? (natural ? (string < 2 ? 0 : 1) : 2) : fret <= 12 ? (natural ? 3 : 4) : 5,
        lit: false, faded: false, usual_s: null, answers: 0, last: null };
      positions.push({ ...p, ...known(p) });
    }
  });
  return { positions, stage, limits: { start_s: 4 } };
}
function rndFrom(seed) { let s = seed; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; }
const E = [0, 0, 0, 0, 0, 0];
const D = [-2, -2, -2, -2, -2, -2];

test('a round is 20 calls from the stage and never the same sound twice running', () => {
  for (let stage = 0; stage < 6; stage++) {
    const state = stateAt(stage, (p) => (p.fret % 2 ? { answers: 3, usual_s: 1 + p.fret / 5, last: '2026-12-01' } : {}));
    for (const kind of ['mix', 'weak']) {
      for (let seed = 1; seed < 60; seed++) {
        const calls = pickRound(state, kind, rndFrom(seed));
        assert.equal(calls.length, ROUND);
        assert.ok(calls.every((c) => c.stage <= stage));
        const twice = calls.findIndex((c, i) => i && c.midi === calls[i - 1].midi);
        assert.equal(twice, -1, `stage ${stage}, ${kind}, seed ${seed}`);
      }
    }
  }
});

test('a mixed round holds my ten slowest and brings in notes never played', () => {
  const state = stateAt(3, (p) => (p.fret <= 5 ? { answers: 3, usual_s: p.string === 3 ? 5 : 1.2, lit: p.string !== 3, last: '2026-12-01' } : {}));
  const calls = pickRound(state, 'mix', rndFrom(5));
  const has = (p) => calls.some((c) => c.string === p.string && c.fret === p.fret);
  assert.ok(slowest(state).slice(0, 10).every(has));
  assert.equal(calls.filter((c) => c.answers === 0).length, 5);
});

test('a faded note counts as one to bring back', () => {
  const state = stateAt(3, (p) => ({ answers: 3, usual_s: p.fret === 7 ? 1 : 2, lit: p.fret !== 7, faded: p.fret === 7, last: '2026-12-01' }));
  assert.ok(pickRound(state, 'mix', rndFrom(3)).some((c) => c.fret === 7));
});

test('in the first stage the notes I have not lit are called about twice as often', () => {
  // eight notes all fit among the "ten slowest", so every one used to be called equally
  const slow = (p) => p.string === 0;
  const state = stateAt(0, (p) => ({ answers: 3, usual_s: slow(p) ? 4 : 1.5, lit: !slow(p), last: '2026-12-01' }));
  for (const kind of ['mix', 'weak']) {
    let unlit = 0;
    let lit = 0;
    for (let seed = 1; seed < 200; seed++) {
      const calls = pickRound(state, kind, rndFrom(seed));
      assert.equal(calls.length, ROUND);
      assert.equal(new Set(calls.map((c) => `${c.string}.${c.fret}`)).size, 8, 'every note still comes up');
      unlit += calls.filter(slow).length;
      lit += calls.filter((c) => !slow(c)).length;
    }
    assert.ok(unlit / lit > 1.8, `${kind}: ${unlit / lit}`); // four notes each way
  }
});

test('in a bigger stage my slowest unlit notes are called twice in a mixed round', () => {
  const slow = (p) => p.string === 3 && p.fret <= 5;
  const state = stateAt(3, (p) => (p.fret <= 5 ? { answers: 3, usual_s: slow(p) ? 5 : 1.2, lit: !slow(p), last: '2026-12-01' } : {}));
  const calls = pickRound(state, 'mix', rndFrom(5));
  const times = (p) => calls.filter((c) => c.string === p.string && c.fret === p.fret).length;
  for (const p of slowest(state).filter((q) => !q.lit).slice(0, 5)) assert.equal(times(p), 2, `${p.string}.${p.fret}`);
});

// ---- steps, show-then-ask, spacing (docs/09; Paolo, 2026-12-28) -----------------------------
const key = (p) => `${p.string}.${p.fret}`;
/** A state as the server sends it: *now* the step, *before* the one before it, the rest known. */
function inStep({ now, before = () => false, known = () => ({}) }) {
  return stateAt(1, (p) => {
    if (now(p)) return { open: true, now: true, show: true };
    if (p.stage === 0 || before(p)) {
      return { open: true, partner: before(p), answers: 6, lit: true, usual_s: 1.4, last: '2026-12-27', ...known(p) };
    }
    return { open: false, show: true };
  });
}
const dString = (p) => p.string === 2 && p.stage === 1;
const aString = (p) => p.string === 1 && p.stage === 0;

test('only what has been opened is ever called', () => {
  const state = inStep({ now: dString, before: aString });
  for (let seed = 1; seed < 40; seed++) {
    assert.ok(pickRound(state, 'mix', rndFrom(seed)).every((c) => c.open));
  }
  assert.equal(pool(state).length, 12);
});

test('a new note is shown, then asked three times, further apart each time', () => {
  const state = inStep({ now: dString, before: aString });
  for (let seed = 1; seed < 100; seed++) {
    const calls = pickRound(state, 'mix', rndFrom(seed));
    const asked = calls.filter((c) => !c.meet);
    assert.equal(asked.length, ROUND);
    for (const p of state.positions.filter((q) => q.now)) {
      const at = calls.flatMap((c, i) => (key(c) === key(p) ? [{ i, meet: c.meet }] : []));
      assert.ok(at[0].meet, `${key(p)} shown first, seed ${seed}`);
      assert.equal(at.filter((x) => x.meet).length, 1);
      assert.ok(at.filter((x) => !x.meet).length >= 3, `asked ${at.length - 1} times, seed ${seed}`);
      assert.ok(at[1].i - at[0].i >= 2, `not straight after it was shown, seed ${seed}`);
    }
    assert.equal(calls.findIndex((c, i) => i && c.midi === calls[i - 1].midi), -1, `seed ${seed}`);
    assert.ok(asked.filter(aString).length >= 4, 'the string before comes along');
  }
});

test('at most four new notes a round, the rest wait', () => {
  const state = inStep({ now: (p) => p.stage === 1 && p.string < 4, before: aString });
  const calls = pickRound(state, 'mix', rndFrom(7));
  assert.equal(calls.filter((c) => c.meet).length, 4);
  const met = new Set(calls.filter((c) => c.meet).map(key));
  assert.ok(calls.every((c) => !c.show || met.has(key(c))), 'none is asked without being shown');
});

test('a step stays close: at most one call from far up the neck', () => {
  const state = stateAt(3, (p) => {
    const band = p.stage === 3 && p.fret >= 10;
    if (band) return { open: true, now: true, show: false, answers: 2, usual_s: 3, last: '2026-12-27' };
    if (p.stage < 3) return { open: true, answers: 6, lit: true, usual_s: 1.4, due: true, last: '2026-12-01' };
    return { open: false };
  });
  for (let seed = 1; seed < 60; seed++) {
    const calls = pickRound(state, 'mix', rndFrom(seed));
    assert.ok(calls.filter((c) => c.fret < 7).length <= 1, `seed ${seed}`);
  }
});

test('after a break the round warms up what I knew, and brings nothing new', () => {
  const state = inStep({ now: dString, before: aString, known: () => ({ lit: false, faded: true, last: '2026-11-01' }) });
  assert.ok(warmingUp(state));
  const calls = pickRound(state, 'mix', rndFrom(3));
  assert.equal(calls.length, ROUND);
  assert.ok(calls.every((c) => c.faded && !c.meet));
  assert.ok(!warmingUp(inStep({ now: dString, before: aString })));
});

test('in a mixed stage the notes that are due come before those that are not', () => {
  const state = stateAt(3, (p) => ({ open: p.stage <= 3, answers: 5, lit: true, usual_s: 1.4,
    due: p.string === 4, last: '2026-12-20' }));
  const calls = pickRound(state, 'mix', rndFrom(11));
  const due = state.positions.filter((p) => p.string === 4 && p.stage <= 3);
  assert.ok(due.every((p) => calls.some((c) => key(c) === key(p))));
});

test('a full sweep is every note of the stage exactly once', () => {
  for (let stage = 0; stage < 6; stage++) {
    const state = stateAt(stage);
    const calls = pickRound(state, 'sweep', rndFrom(9));
    assert.equal(new Set(calls.map((c) => `${c.string}.${c.fret}`)).size, pool(state).length);
    assert.equal(calls.length, pool(state).length);
  }
});

test('weak spots with no history yet is an ordinary round, not an empty one', () => {
  assert.equal(pickRound(stateAt(0), 'weak', rndFrom(2)).length, ROUND);
});

test('high and low are said only where the string has the note twice in this stage', () => {
  const at = (stage, string, fret) => pickRound(stateAt(stage), 'sweep', rndFrom(4)).find((c) => c.string === string && c.fret === fret);
  assert.equal(at(3, 3, 2).octave, ''); // A on the G string: fret 14 is not asked yet
  assert.equal(at(5, 3, 2).octave, 'low');
  assert.equal(at(5, 3, 14).octave, 'high');
  assert.equal(at(3, 0, 12).octave, 'high');
  assert.deepEqual(spoken({ label: 'B♭', octave: 'high' }, 'A string'), ['B flat', 'A string, high']);
  assert.deepEqual(spoken({ label: 'B', octave: '' }, 'A string'), ['B', 'A string']);
});

test('the note and the string are said apart, with a pause between', async () => {
  const log = [];
  await sayInTurn(['B', 'A string'], async (t) => log.push(t), async () => log.push('pause'), () => true);
  assert.deepEqual(log, ['B', 'pause', 'A string']);
});

test('a call that has moved on does not finish being said', async () => {
  const log = [];
  let wanted = true;
  await sayInTurn(['B', 'A string'], async (t) => log.push(t), async () => { wanted = false; }, () => wanted);
  assert.deepEqual(log, ['B']);
});

test('in D standard, A on the G string is listened for two semitones down', () => {
  const a = { string: 3, fret: 2, midi: 57 };
  assert.equal(sounding(a, D), 55);
  assert.equal(judge(a, D, { midi: 55 }).kind, 'hit');
  assert.equal(judge(a, D, { midi: 57 }).kind, 'wrong');
  assert.equal(judge(a, E, { midi: 57 }).kind, 'hit');
});

test('an octave out is a hint, with the way to go; a tap also knows the string', () => {
  const a = { string: 3, fret: 2, midi: 57 };
  assert.deepEqual(judge(a, E, { midi: 69 }), { kind: 'octave', higher: false });
  assert.deepEqual(judge(a, E, { midi: 45 }), { kind: 'octave', higher: true });
  assert.equal(judge(a, E, { midi: 57, tap: { string: 3, fret: 2 } }).kind, 'hit');
  assert.equal(judge(a, E, { midi: 57, tap: { string: 2, fret: 7 } }).kind, 'string');
  assert.equal(judge(a, E, { midi: 45, tap: { string: 1, fret: 0 } }).kind, 'wrong');
});

test('a missed note is called again three later, but not in a sweep or past the end', () => {
  const calls = Array.from({ length: 6 }, (_, i) => ({ midi: 40 + i }));
  assert.equal(comeBack(calls, 0, 'mix'), true);
  assert.equal(calls[3].midi, 40);
  assert.equal(comeBack(calls, 4, 'mix'), false);
  assert.equal(comeBack(calls, 1, 'sweep'), false);
  assert.equal(comeBack([{ midi: 1 }, { midi: 2 }, { midi: 1 }, { midi: 3 }], 0, 'mix'), false);
});

test('the pacer moves at my usual speed for each note', () => {
  const calls = [{ expected: 2 }, { expected: 4 }];
  assert.deepEqual([0, 1, 2, 4, 6, 99].map((t) => pacer(calls, t)), [0, 0.5, 1, 1.5, 2, 2]);
  assert.deepEqual([1, 3, 8].map((expected) => patience({ expected })), [4, 7.5, 9]);
});

test('the page is a route, linked from the dashboard title in both its states', () => {
  assert.ok(matchRoute('#/fretboard', normalizeCapabilities(null)));
  const dash = read('../screens/dashboard.js');
  assert.equal((dash.match(/\$\{TOOL_LINKS\}/g) || []).length, 1, 'one shared top bar');
  assert.equal((dash.match(/dashBarHtml\(/g) || []).length, 3, 'defined once, used by both dashboard render paths');
  assert.match(read('../index.html'), /\/web\/css\/fretboard\.css/);
});

test('home is the neck and Start: numbers are behind Stats, set-once things behind Settings', () => {
  const src = read('../screens/fretboard.js');
  const home = src.slice(src.indexOf('function home()'), src.indexOf('function openSheet'));
  assert.doesNotMatch(home, /Slowest|Stages<|data-set=|data-mic|fb-key/);
  assert.match(src, /data-sheet="stats"/);
  assert.match(read('../tools.js'), /data-sheet="settings"/);
});

test('the microphone is let go on leaving the page and when it goes to the background', () => {
  const src = read('../screens/fretboard.js');
  assert.match(src, /visibilitychange/);
  assert.match(src, /return \(\) => \{[^}]*stopMic\(\)/s);
});

if (failures) process.exitCode = 1;
