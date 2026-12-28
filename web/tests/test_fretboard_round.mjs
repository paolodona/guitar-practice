// web/tests/test_fretboard_round.mjs — what a round sends to the server, and when. The history is
// append-only, so a round that went wrong (the mic not hearing) has to be droppable BEFORE it is
// sent: answers are held until the round ends or is kept (Paolo, 2026-12-28).
//
// The real screen, on a stand-in page and server; answered by tapping.
import assert from 'node:assert/strict';

const posted = [];
const listeners = { el: {}, doc: {} };
globalThis.window = { scrollTo() {},
  AudioContext: class { state = 'running'; close() { return Promise.resolve(); } } };
globalThis.document = { visibilityState: 'visible',
  addEventListener: (type, fn) => { listeners.doc[type] = fn; }, removeEventListener() {} };
globalThis.location = { pathname: '/', search: '', hash: '' };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
if (!globalThis.navigator) globalThis.navigator = {}; // Node 20 has none

const positions = [[0, 0], [0, 1], [0, 3], [0, 5], [1, 0], [1, 2], [1, 3], [1, 5]].map(([string, fret]) => {
  const midi = [40, 45][string] + fret;
  const name = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][midi % 12];
  return { string, fret, midi, sharp: name, flat: name, stage: 0, level: 0, lit: false, faded: false,
    usual_s: null, answers: 0, misses: 0, last: null };
});
const state = {
  instrument: 'guitar', instruments: { guitar: 'Guitar' }, stage: 0, rounds: [], lit: 0, total: 8,
  strings: [{ name: 'Low E string', short: 'E', open: 40 }, { name: 'A string', short: 'A', open: 45 }],
  stages: [{ name: 'Low strings', lit: 0, total: 8 }, { name: 'More', lit: 0, total: 20 }],
  positions, limits: { instant_s: 1.5, quick_s: 2.5, slow_s: 4, start_s: 4, fade_days: 21, stage_share: 0.9 },
  tunings: { 'E standard': [0, 0] },
};
const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('/fretboard/answers')) { posted.push(JSON.parse(init.body)); return json({}); }
  if (String(url).includes('/fretboard')) return json(state);
  return new Response('', { status: 404 });
};
console.warn = () => {}; // no sound here

const { mount } = await import('../screens/fretboard.js');
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function page() {
  const found = new Map();
  const stub = () => ({ dataset: {}, style: { getPropertyValue: () => '' }, textContent: '', innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, firstChild: { textContent: '' },
    scrollIntoView() {}, focus() {}, insertAdjacentHTML() {}, remove() {} });
  const el = { innerHTML: '',
    addEventListener: (type, fn) => { listeners.el[type] = fn; }, removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: (q) => {
      if (q === '[data-sheet-back]' || q === '.fb-cell--selected' || q === '.fb-result') return null;
      if (!found.has(q)) found.set(q, stub());
      return found.get(q);
    } };
  const unmount = mount(el, { state, settings: { answer_with: 'tap', say: false, play: false, tuning: 'E standard' } });
  const click = (dataset) => listeners.el.click({ target: { dataset: {},
    closest: () => ({ dataset, classList: { add() {} } }) } });
  const said = () => el.querySelector('.fb-said').textContent;
  /** Tap round the neck until the note called is found, then wait for the next call. */
  const answer = async () => {
    for (const p of positions) {
      click({ place: `${p.string}.${p.fret}` });
      if (/^\d|There it is|That’s it/.test(said())) break;
    }
    assert.match(said(), /^\d|There it is|That’s it/, 'found the note');
    await wait(1100);
  };
  return { el, click, answer, unmount };
}

const said = (p) => p.el.querySelector('.fb-said').textContent;
let p = page();
p.click({ go: 'mix' });
await wait(10);
await p.answer();
await p.answer();
assert.equal(posted.length, 0, 'nothing is sent while the round is on');
p.click({ quit: '' });
assert.match(p.el.innerHTML, /data-keep/);
assert.match(p.el.innerHTML, /data-discard/);
assert.match(p.el.innerHTML, /2 answers/);
p.click({ discard: '' });
await wait(20);
assert.equal(posted.length, 0);
assert.match(p.el.innerHTML, /data-go="mix"/, 'back at the neck');
console.log('ok - quitting asks, and Discard sends nothing');

p.click({ go: 'mix' });
await wait(10);
await p.answer();
await p.answer();
p.click({ quit: '' });
p.click({ keep: '' });
await wait(20);
assert.equal(posted.length, 2);
assert.equal(new Set(posted.map((a) => a.round)).size, 1);
console.log('ok - Keep sends what was answered');

posted.length = 0;
p.click({ go: 'mix' });
await wait(10);
p.click({ quit: '' });
assert.match(p.el.innerHTML, /data-go="mix"/);
assert.doesNotMatch(p.el.innerHTML, /data-discard/);
console.log('ok - quitting before the first answer asks nothing');

p.click({ go: 'mix' });
await wait(10);
await p.answer();
document.visibilityState = 'hidden'; // gone to another app to sort the mic out
listeners.doc.visibilitychange();
document.visibilityState = 'visible';
assert.match(p.el.innerHTML, /data-discard/);
assert.equal(posted.length, 0);
p.unmount(); // left without choosing: the answers are not lost
await wait(20);
assert.equal(posted.length, 1);
console.log('ok - leaving the app asks on return; leaving the page keeps the answers');

posted.length = 0;
p = page();
p.click({ go: 'sweep' });
await wait(10);
for (let i = 0; i < 8; i++) {
  assert.equal(posted.length, 0);
  await p.answer();
}
await wait(50);
assert.equal(posted.length, 8);
console.log('ok - a finished round is sent at its end');

// a finished round finds nothing left to send; that must not stop the next one being sent
// (live until 2026-12-28: it did, and every later round of the visit stayed on the phone)
posted.length = 0;
p.click({ go: 'sweep' });
await wait(10);
for (let i = 0; i < 8; i++) await p.answer();
await wait(50);
assert.equal(posted.length, 8);
console.log('ok - the round after that is sent too');

// a new note is shown first: playing it is not an answer, so nothing about it is sent
posted.length = 0;
for (const q of positions) Object.assign(q, { open: q.string === 0, now: q.string === 0, show: q.string === 0 });
state.step = { index: 0, count: 2, name: 'Low E string', more: 4, next: 'A string' };
p = page();
assert.match(p.el.innerHTML, /Low E string/);
assert.match(p.el.innerHTML, /4 more to open A string/);
p.click({ go: 'mix' });
await wait(10);
for (let i = 0; i < 4; i++) {
  assert.match(said(p), /New one/, `shown ${i}`);
  await p.answer();
}
assert.doesNotMatch(said(p), /New one/);
await p.answer();
p.click({ quit: '' });
assert.match(p.el.innerHTML, /1 answer /, 'the four shown ones are not answers');
p.click({ keep: '' });
await wait(20);
assert.equal(posted.length, 1);
console.log('ok - a shown note is not recorded, the ones asked after it are');
p.unmount();
process.exit(0);
