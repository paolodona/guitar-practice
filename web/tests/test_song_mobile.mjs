// The phone song screen: its pure helpers, and that song.js really hands over to it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fmtTime, barBeat } from '../screens/song-mobile.js';

assert.equal(fmtTime(0), '0:00.0');
assert.equal(fmtTime(83.44), '1:23.4');
assert.equal(fmtTime(-3), '0:00.0');
// 120 bpm 4/4, grid at 0: beat = 0.5 s, bar = 2 s
const tempo = { bpm: 120, time_signature: '4/4', grid_offset_s: 0 };
assert.equal(barBeat(0, tempo), '1.1');
assert.equal(barBeat(2.5, tempo), '2.2');
assert.equal(barBeat(5, { ...tempo, bpm: 0 }), '', 'no tempo -> no invented bar numbers');

const song = fs.readFileSync(new URL('../screens/song.js', import.meta.url), 'utf8');
assert.match(song, /if \(isPhone\(\)\) return mountPhone\(el, payload\);/);
// a tap on an empty waveform must never create anything: the phone screen has no create handler
const mobile = fs.readFileSync(new URL('../screens/song-mobile.js', import.meta.url), 'utf8');
assert.ok(!/attachCreateHandler/.test(mobile));
console.log('ok');
