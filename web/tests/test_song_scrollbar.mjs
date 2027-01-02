// web/tests/test_song_scrollbar.mjs — the song screen's scrollbar under a zoomed waveform: the
// thumb says where the window is in the recording, dragging it (or pressing the track) moves it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FIT_ZOOM_PAN, MIN_THUMB_PX, scrollThumb, scrollDrag, scrollCentre, attachScrollbar,
  wheelNotches, createGlide,
} from '../timeline.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

test('unzoomed, the thumb fills the track', () => {
  assert.deepEqual(scrollThumb(FIT_ZOOM_PAN, 1000), { leftPx: 0, widthPx: 1000 });
});

test('zoomed, the thumb is the window: its share and its place', () => {
  assert.deepEqual(scrollThumb({ zoom: 4, left: 0.25 }, 1000), { leftPx: 250, widthPx: 250 });
});

test('at the deepest zoom the thumb stays grabbable and ends flush with the track', () => {
  const end = scrollThumb({ zoom: 64, left: 1 - 1 / 64 }, 600);
  assert.equal(end.widthPx, MIN_THUMB_PX);
  assert.ok(Math.abs(end.leftPx + end.widthPx - 600) < 1e-9);
});

test('a drag moves the window with the thumb, and stops at both ends', () => {
  const at = { zoom: 4, left: 0.25 };
  assert.deepEqual(scrollDrag(at, 100, 1000), { zoom: 4, left: 0.35 });
  assert.equal(scrollDrag(at, -9999, 1000).left, 0);
  assert.equal(scrollDrag(at, 9999, 1000).left, 0.75);
  assert.equal(scrollDrag(FIT_ZOOM_PAN, 100, 1000), FIT_ZOOM_PAN);
});

test('pressing the track centres the window there', () => {
  assert.deepEqual(scrollCentre({ zoom: 4, left: 0 }, 0.5), { zoom: 4, left: 0.375 });
  assert.equal(scrollCentre({ zoom: 4, left: 0 }, 1).left, 0.75);
});

function fakeEl() {
  const listeners = {};
  return {
    listeners,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    setPointerCapture: () => {},
    // 500 px on screen, whatever CSS scale the page is under
    getBoundingClientRect: () => ({ left: 100, width: 500 }),
    fire(type, e) { listeners[type]?.({ button: 0, pointerId: 1, preventDefault() {}, ...e }); },
  };
}

function wired(start) {
  const track = fakeEl();
  const thumb = {};
  const state = { view: start, dragging: false };
  const bar = attachScrollbar(track, thumb, {
    get: () => state.view,
    set: (next) => { state.view = next; },
    onDrag: (on) => { state.dragging = on; },
  });
  return { track, thumb, state, bar };
}

test('dragging the thumb pans, and says a drag is on until release', () => {
  const { track, thumb, state } = wired({ zoom: 4, left: 0 });
  track.fire('pointerdown', { target: thumb, clientX: 110 });
  assert.equal(state.dragging, true);
  assert.equal(state.view.left, 0); // taking hold moves nothing
  track.fire('pointermove', { clientX: 160 });
  assert.equal(state.view.left, 0.1);
  track.fire('pointerup', {});
  assert.equal(state.dragging, false);
  track.fire('pointermove', { clientX: 300 });
  assert.equal(state.view.left, 0.1);
});

test('pressing beside the thumb jumps there and carries on dragging', () => {
  const { track, state } = wired({ zoom: 4, left: 0 });
  track.fire('pointerdown', { target: track, clientX: 350 });
  assert.equal(state.view.left, 0.375);
  track.fire('pointermove', { clientX: 400 });
  assert.equal(state.view.left, 0.475);
});

test('render() places the thumb as percentages', () => {
  const { thumb, bar } = wired({ zoom: 4, left: 0.25 });
  thumb.style = {};
  bar.render();
  assert.equal(thumb.style.left, '25%');
  assert.equal(thumb.style.width, '25%');
});

const song = readFileSync(fileURLToPath(new URL('../screens/song.js', import.meta.url)), 'utf8');

test('the song screen has the bar under the waveform, repainted with it', () => {
  assert.ok(song.indexOf('data-wave-host') < song.indexOf('data-wave-scroll'));
  assert.ok(song.indexOf('data-wave-scroll') < song.indexOf('data-patch-lane'));
  assert.match(song, /function repaintView\(\) \{[^}]*scrollbar\.render\(\)/);
});

test('playback does not page the window away from under a drag', () => {
  assert.match(song, /transportPlaying && !scrollDragging && !glide\.active\(\) && !followingRepaint/);
});

test('a wheel notch is one step; a trackpad\'s small deltas are small steps', () => {
  assert.equal(wheelNotches({ deltaY: 100, deltaX: 0, deltaMode: 0 }), 1);
  assert.equal(wheelNotches({ deltaY: -125, deltaX: 0, deltaMode: 0 }), -1);
  assert.equal(wheelNotches({ deltaY: 10, deltaX: 0, deltaMode: 0 }), 0.1);
  assert.equal(wheelNotches({ deltaY: 0, deltaX: -100, deltaMode: 0 }), -1); // shift+wheel, sideways
  assert.equal(wheelNotches({ deltaY: 3, deltaX: 0, deltaMode: 1 }), 0.99); // lines (Firefox)
});

function gliding(start) {
  const state = { view: start, frames: [], now: 0, seen: [] };
  const glide = createGlide({
    get: () => state.view,
    set: (next) => { state.view = next; state.seen.push(next.left); },
    requestFrame: (fn) => { state.frames.push(fn); },
  });
  const step = () => { const fn = state.frames.shift(); state.now += 16; fn?.(state.now); return !!fn; };
  const settle = () => { let n = 0; while (step() && n < 500) n += 1; };
  return { state, glide, step, settle };
}

test('a pan arrives over several frames, always in the same direction', () => {
  const { state, glide, settle } = gliding({ zoom: 4, left: 0.25 });
  glide.pan(1);
  assert.equal(state.view.left, 0.25);
  assert.equal(glide.active(), true);
  settle();
  assert.equal(state.view.left, 0.5);
  assert.equal(glide.active(), false);
  assert.ok(state.seen.length >= 5);
  assert.ok(state.seen.every((v, i) => i === 0 || v > state.seen[i - 1]));
});

test('notches that arrive during a glide add up', () => {
  const { state, glide, step, settle } = gliding({ zoom: 4, left: 0.25 });
  glide.pan(0.4);
  step(); step();
  glide.pan(0.4);
  settle();
  assert.ok(Math.abs(state.view.left - 0.45) < 1e-9);
});

test('anything else that moves the window ends the glide', () => {
  const { state, glide, step, settle } = gliding({ zoom: 4, left: 0.25 });
  glide.pan(1);
  step(); step();
  const zoomed = { zoom: 8, left: 0.1 };
  state.view = zoomed;
  settle();
  assert.equal(state.view, zoomed);
  assert.equal(glide.active(), false);
});

test('the song screen glides its alt+wheel pan and holds the follow meanwhile', () => {
  assert.match(song, /glide\.pan\(wheelNotches\(event\) \* PAN_STEP\)/);
  assert.match(song, /!scrollDragging && !glide\.active\(\)/);
});

if (failures) process.exit(1);
