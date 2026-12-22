// web/tests/test_devices_screen.mjs — docs/09 task 5.5: Settings → Devices (screens/devices.js)
// and how the rest of the app is wired to web/devices.js. Plain node script. The DOM is not
// driven here (no browser): the pure helpers are run, and the wiring is pinned lint-style, the
// same way test_gx100.mjs pins song.js / practice.js.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PAIR_TTL_MS, TWO_KEYS_NOTE, SYNC_WARNING, pairCommand, migrateCommands, countdownLabel, pcStatus,
} from '../screens/devices.js';
import { matchRoute } from '../app.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

test('the pairing command is exactly `practice-agent pair ABCD-EFGH`', () => {
  assert.equal(pairCommand('ABCD-EFGH'), 'practice-agent pair ABCD-EFGH');
});

test('the countdown runs from 10:00 down and is null once expired', () => {
  assert.equal(PAIR_TTL_MS, 600000);
  const t0 = Date.parse('2026-12-21T10:00:00Z');
  const expires = new Date(t0 + PAIR_TTL_MS).toISOString();
  assert.equal(countdownLabel(expires, t0), '10:00');
  assert.equal(countdownLabel(expires, t0 + 1000), '9:59');
  assert.equal(countdownLabel(expires, t0 + 540000), '1:00');
  assert.equal(countdownLabel(expires, t0 + 599500), '0:01');
  assert.equal(countdownLabel(expires, t0 + PAIR_TTL_MS), null);
  assert.equal(countdownLabel(expires, t0 + PAIR_TTL_MS + 5000), null);
});

test('the explanation says BOTH switches must be on, and names the local command', () => {
  assert.match(TWO_KEYS_NOTE, /BOTH/);
  assert.match(TWO_KEYS_NOTE, /Send Program Changes/);
  assert.match(TWO_KEYS_NOTE, /practice-agent allow-pc/);
});

test('pcStatus says which key is missing', () => {
  assert.match(pcStatus({ send_program_changes: false, online: true, pc_allowed_locally: true, driver: 'gx100' }), /Turn on .Send Program Changes/);
  assert.match(pcStatus({ send_program_changes: true, online: true, pc_allowed_locally: false, driver: 'gx100' }), /practice-agent allow-pc gx100 on/);
  assert.match(pcStatus({ send_program_changes: true, online: true, pc_allowed_locally: true, driver: 'gx100' }), /Both switches are on/);
  assert.match(pcStatus({ send_program_changes: true, online: false, pc_allowed_locally: false, driver: 'gx100' }), /checked when it is online/);
});

test('reading names is behind a confirmation that says the device steps through 128 memories', () => {
  assert.match(SYNC_WARNING, /128/);
  const src = read('../screens/devices.js');
  // Asked through the app's one dialog (web/confirm.js), never window.confirm (docs/11 A).
  assert.ok(/confirmDialog\(\{[^}]*body: SYNC_WARNING/.test(src), 'the sync must ask first');
  assert.ok(!/globalThis\.confirm|window\.confirm/.test(src), 'no native confirm on this screen');
  assert.ok(src.includes("(d.capabilities || []).includes('patches')"), '"Read names" only for a device that reports patches');
});

test('#/devices is always routable (you need it to get an agent in the first place)', () => {
  const caps = { devices: false, capture: false, library_scan: false, spotify_import: false };
  assert.ok(matchRoute('#/devices', caps));
});

test('the screen talks to the documented endpoints and nothing else', () => {
  const src = read('../screens/devices.js');
  assert.ok(src.includes("post('/me/pairing-codes', { kind: 'agent' })"));
  assert.ok(src.includes("get('/me/devices')"));
  assert.ok(/patch\(`\/me\/devices\/\$\{encodeURIComponent\(id\)\}`, \{ send_program_changes:/.test(src));
  assert.ok(/del\(`\/me\/devices\/\$\{encodeURIComponent\(id\)\}`\)/.test(src));
});

// ---- wiring --------------------------------------------------------------------------------

test('app.js starts the device layer BEFORE the live socket, and no longer opens Web MIDI itself', () => {
  const src = read('../app.js');
  assert.ok(!/attachMidi/.test(src), 'devices.js decides whether Web MIDI opens; app.js must not also do it');
  assert.ok(src.indexOf('startDevices()') > 0);
  assert.ok(src.indexOf('startDevices()') < src.indexOf('connectLive()'), 'the first agent frame must not be missed');
});

test('both screens claim the pedal on mount and release it on unmount', () => {
  for (const f of ['../screens/song.js', '../screens/practice.js']) {
    const src = read(f);
    assert.ok(/const releaseInput = claimInput\(\)/.test(src), `${f} must claim`);
    assert.ok(/releaseInput\(\);/.test(src), `${f} must release`);
  }
});

test('the patch lane is hidden unless a patches device is present, and the foot caption unless any device is', () => {
  const song = read('../screens/song.js');
  assert.ok(/patchLaneEl\.style\.display = deviceGates\(\)\.patchLane \? '' : 'none'/.test(song));
  const practice = read('../screens/practice.js');
  assert.ok(/patchLaneEl\.style\.display = deviceGates\(\)\.patchLane \? '' : 'none'/.test(practice));
  assert.ok(/midiStatusEl\.style\.display = deviceGates\(\)\.footLegend \? '' : 'none'/.test(practice));
  assert.ok(!/disabled.*deviceGates|deviceGates.*disabled/.test(song + practice), 'hidden, never "disabled"');
});

test('a Program Change is never sent from a screen except through gx100.js\'s sendProgramChange', () => {
  for (const f of ['../screens/song.js', '../screens/practice.js']) {
    const src = read(f);
    assert.ok(!/select_patch|agent_cmd/.test(src), `${f} must not talk to the agent directly`);
  }
  const gx = read('../gx100.js');
  assert.ok(/sendPatchViaAgent\(/.test(gx));
  assert.ok(!/0xB0|0xb0/.test(gx));
});

test('devices.js: no Web MIDI call of its own, and no Program Change without the two-key check', () => {
  const src = read('../devices.js');
  assert.ok(!/requestMIDIAccess/.test(src), 'Web MIDI belongs to midi.js / gx100.js');
  const fn = src.match(/async function sendPatch\([\s\S]*?\n  \}/)[0];
  assert.ok(fn.includes('send_program_changes'));
  assert.ok(fn.includes('pc_allowed_locally'));
});


// The migration needs a CLI pairing code, and this page only made agent codes, so Paolo had to paste
// a fetch() into the browser console to get one (2026-12-21).
test('the migrate commands are the two PowerShell lines, import then verify', () => {
  const out = migrateCommands('WXYZ-1234', 'https://practice.rambass.com');
  assert.equal(out.import, 'uv run woodshed migrate-local --server https://practice.rambass.com --code WXYZ-1234');
  assert.equal(out.verify, 'uv run woodshed migrate-local --server https://practice.rambass.com --verify');
});

test('the migrate card asks for a cli code and the device card still asks for an agent code', () => {
  const src = read('../screens/devices.js');
  assert.ok(/data-pair-cli/.test(src), 'a button for the migration code');
  assert.ok(/post\('\/me\/pairing-codes', \{ kind: 'cli' \}\)/.test(src));
  assert.ok(/post\('\/me\/pairing-codes', \{ kind: 'agent' \}\)/.test(src));
});

if (failures) process.exitCode = 1;
