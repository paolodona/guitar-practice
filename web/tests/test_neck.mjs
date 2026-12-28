// web/tests/test_neck.mjs — the drawn neck has a real neck's inlay dots: one at frets 3, 5, 7, 9,
// 15, 17, 19 and 21, two at 12 and 24. A dot sits on the line between two string rows, so a note
// drawn on a string does not cover it.
import assert from 'node:assert/strict';
import { neckHtml } from '../neck.js';

const strings = (n) => Array.from({ length: n }, (_, i) => ({ short: String(i), open: 40 + 5 * i }));
const draw = (n, from, to) => neckHtml({ strings: strings(n), from, to, cell: () => '' });
/** [column, top row] of every dot; a dot spans that row and the next. */
const dots = (html) => [...html.matchAll(/class="fb-inlay" style="--f:(\d+);--row:(\d+)"/g)]
  .map((m) => [Number(m[1]), Number(m[2])]);
const at = (html, col) => dots(html).filter(([f]) => f === col).map(([, row]) => row);

const whole = draw(6, 0, 24);
assert.deepEqual([...new Set(dots(whole).map(([f]) => f))], [3, 5, 7, 9, 12, 15, 17, 19, 21, 24]);
for (const f of [3, 5, 7, 9, 15, 17, 19, 21]) assert.deepEqual(at(whole, f), [3], `fret ${f}`);
for (const f of [12, 24]) assert.deepEqual(at(whole, f), [2, 4], `fret ${f}`);
console.log('ok - one dot at 3 5 7 9 15 17 19 21, two at 12 and 24');

// basses: 4 strings, and 5 where the middle of the neck is a string, so the dot moves off it
for (const [n, single, double] of [[4, 2, [1, 3]], [5, 2, [1, 4]]]) {
  const html = draw(n, 0, 12);
  assert.deepEqual(at(html, 3), [single], `${n} strings`);
  assert.deepEqual(at(html, 12), double, `${n} strings`);
}
console.log('ok - dots sit between strings on 4, 5 and 6 string necks');

// a shape drawn from fret 5: columns count from the first fret drawn
assert.deepEqual(dots(draw(6, 5, 9)), [[0, 3], [2, 3], [4, 3]]);
console.log('ok - a neck that starts up the fretboard keeps its dots on the right frets');
