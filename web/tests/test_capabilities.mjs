// web/tests/test_capabilities.mjs — docs/09 task 2.9 / section 6.6: what `GET /auth/me`
// says this deployment can do decides which screens EXIST. Capture, the library scan and
// Spotify import are all false in v1, and a hidden screen must not be routable (typing
// #/capture into the bar is "No such page", not a screen that 404s its own endpoints).
// Also: the song payload's `shift` object is unwrapped to the number the screens read.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ROUTES, CAPABILITY_KEYS, normalizeCapabilities, setSession, getSession, capabilities,
  matchRoute, normalizeSong,
} from '../app.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

const V1 = { devices: false, capture: false, library_scan: false, spotify_import: false };

test('the capability keys are exactly the four /auth/me reports', () => {
  assert.deepEqual([...CAPABILITY_KEYS].sort(), ['capture', 'devices', 'library_scan', 'spotify_import']);
});

test('normalizeCapabilities: missing, null and non-true all mean false', () => {
  assert.deepEqual(normalizeCapabilities(undefined), V1);
  assert.deepEqual(normalizeCapabilities(null), V1);
  assert.deepEqual(normalizeCapabilities({ capture: 'yes', devices: 1, extra: true }), V1);
  assert.equal(normalizeCapabilities({ capture: true }).capture, true);
});

test('with v1 capabilities #/capture and #/library are not routable', () => {
  assert.equal(matchRoute('#/capture', V1), null);
  assert.equal(matchRoute('#/library', V1), null);
  assert.equal(matchRoute('#/capture/anything', V1), null);
});

test('the screens that are always there stay routable under v1', () => {
  assert.ok(matchRoute('#/', V1));
  assert.equal(matchRoute('#/song/abc123', V1).params.slug, 'abc123');
  assert.equal(matchRoute('#/practice/abc123/solo', V1).params.sectionId, 'solo');
  assert.equal(matchRoute('#/progress/abc123', V1).params.slug, 'abc123');
});

test('turning a capability on makes exactly its route routable', () => {
  assert.ok(matchRoute('#/capture', { ...V1, capture: true }));
  assert.equal(matchRoute('#/library', { ...V1, capture: true }), null);
  assert.ok(matchRoute('#/library', { ...V1, library_scan: true }));
});

test('every gated route names a real capability key', () => {
  for (const route of ROUTES) {
    if (route.requires) assert.ok(CAPABILITY_KEYS.includes(route.requires), route.requires);
  }
  assert.ok(ROUTES.some((r) => r.requires === 'capture'));
  assert.ok(ROUTES.some((r) => r.requires === 'library_scan'));
});

test('the session defaults to nothing allowed, and setSession reads /auth/me\'s shape', () => {
  assert.deepEqual(capabilities(), {}, 'before /auth/me is read nothing is on');
  assert.equal(matchRoute('#/capture'), null, 'the default matcher uses the live session');
  setSession({ signed_in: true, user: { id: 'u', email: 'a@b', display_name: 'A' }, capabilities: { ...V1 } });
  assert.equal(getSession().signedIn, true);
  assert.equal(getSession().user.display_name, 'A');
  assert.deepEqual(capabilities(), V1);
  setSession({ signed_in: false });
  assert.equal(getSession().signedIn, false);
});

test('the dashboard offers no capture / library link unless its capability is on', () => {
  const src = readFileSync(fileURLToPath(new URL('../screens/dashboard.js', import.meta.url)), 'utf8');
  for (const m of src.matchAll(/href="#\/(capture|library)"/g)) {
    const before = src.slice(Math.max(0, m.index - 400), m.index);
    assert.ok(/capabilities\(\)|captureEnabled|libraryEnabled|\$\{capture/.test(before),
      `a #/${m[1]} link at offset ${m.index} is not behind a capability check`);
  }
});

test('normalizeSong unwraps shift {value, source} to the number and keeps the source', () => {
  const out = normalizeSong({ id: 's', slug: 's', shift: { value: -2, source: 'override' } });
  assert.equal(out.shift, -2);
  assert.equal(out.shift_source, 'override');
  assert.equal(normalizeSong({ id: 's', shift: 3 }).shift, 3, 'an already-numeric shift is left alone');
  assert.equal(normalizeSong({ id: 's' }).shift, 0);
});

process.exit(failures === 0 ? 0 : 1);
