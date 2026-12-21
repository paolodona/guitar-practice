// web/tests/test_dashboard_playing_time.mjs — screens/dashboard.js's
// playingTimeLabel, the footer's "N SONGS IN THIS SETLIST · Xh Ym PLAYING
// TIME" figure. mount()/render() need a DOM and are not exercised here (see
// test_seek.mjs's note on the trade).

import assert from 'node:assert/strict';
import { playingTimeLabel } from '../screens/dashboard.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); }
  catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

test('playingTimeLabel is "Nh Nm" past an hour', () => {
  assert.equal(playingTimeLabel(5520), '1h 32m');
});

test('playingTimeLabel drops the hours under an hour', () => {
  assert.equal(playingTimeLabel(1800), '30m');
});

test('playingTimeLabel rounds to the nearest minute', () => {
  assert.equal(playingTimeLabel(89), '1m');
});

test('playingTimeLabel is "0m" with no bound songs', () => {
  assert.equal(playingTimeLabel(0), '0m');
  assert.equal(playingTimeLabel(undefined), '0m');
});

process.exit(failures === 0 ? 0 : 1);
