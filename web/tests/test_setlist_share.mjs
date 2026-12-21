// web/tests/test_setlist_share.mjs — docs/09 task 3.6: the pure helpers of
// screens/setlist-share.js and overrides.js. The screens' DOM is not exercised here.

import assert from 'node:assert/strict';
import {
  expiryLabel, inviteStatusLabel, memberAction, defaultsPatch, PRIVACY_NOTE, roleLabel,
} from '../screens/setlist-share.js';
import { sourceLabel, overrideBody, OVERRIDE_RANGES } from '../overrides.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

const now = new Date('2026-12-21T12:00:00Z');
const inDays = (d, h = 0) => new Date(now.getTime() + d * 86400000 + h * 3600000).toISOString();

test('expiry reads in days, tomorrow, hours, or expired', () => {
  assert.equal(expiryLabel(inDays(13, 2), now), 'Expires in 13 days');
  assert.equal(expiryLabel(inDays(1, 2), now), 'Expires tomorrow');
  assert.equal(expiryLabel(inDays(0, 5), now), 'Expires in 5 hours');
  assert.equal(expiryLabel(inDays(-1), now), 'Expired');
  assert.equal(expiryLabel(null, now), 'Never expires');
});

test('invite status: live shows expiry and uses; dead ones say why', () => {
  assert.equal(inviteStatusLabel({ status: 'live', expires_at: inDays(6, 1), uses: 2, max_uses: null }, now),
    'Expires in 6 days · 2 joined');
  assert.equal(inviteStatusLabel({ status: 'live', expires_at: inDays(6, 1), uses: 0, max_uses: 5 }, now),
    'Expires in 6 days · 0 of 5 joined');
  assert.equal(inviteStatusLabel({ status: 'revoked' }, now), 'Revoked');
  assert.equal(inviteStatusLabel({ status: 'expired' }, now), 'Expired');
  assert.equal(inviteStatusLabel({ status: 'used_up', uses: 5, max_uses: 5 }, now), 'All 5 uses taken');
});

test('who can leave or be removed', () => {
  const me = { user_id: 'u1', role: 'member', me: true };
  const owner = { user_id: 'u0', role: 'owner', me: false };
  const other = { user_id: 'u2', role: 'member', me: false };
  assert.equal(memberAction(me, 'member'), 'leave');
  assert.equal(memberAction(owner, 'member'), null);
  assert.equal(memberAction(other, 'member'), null);
  assert.equal(memberAction({ ...owner, me: true }, 'owner'), null, 'the owner cannot leave');
  assert.equal(memberAction(other, 'owner'), 'remove');
  assert.equal(roleLabel('owner'), 'Owner');
  assert.equal(roleLabel('member'), 'Member');
});

test('the privacy note says sections and reps stay private, in instrument-neutral words', () => {
  assert.match(PRIVACY_NOTE, /sections/i);
  assert.match(PRIVACY_NOTE, /reps/i);
  assert.match(PRIVACY_NOTE, /private/i);
  assert.doesNotMatch(PRIVACY_NOTE, /guitar|bass|drum/i);
});

test('defaults input: empty clears, numbers are range-checked', () => {
  assert.deepEqual(defaultsPatch('default_shift', ''), { value: null });
  assert.deepEqual(defaultsPatch('default_shift', '-2'), { value: -2 });
  assert.equal(defaultsPatch('default_shift', '7').error.length > 0, true);
  assert.equal(defaultsPatch('default_shift', '1.5').error.length > 0, true);
  assert.deepEqual(defaultsPatch('default_tempo_pct', '80'), { value: 80 });
  assert.ok(defaultsPatch('default_tempo_pct', '10').error);
  assert.deepEqual(defaultsPatch('default_gain_db', '-3.5'), { value: -3.5 });
  assert.ok(defaultsPatch('default_gain_db', '30').error);
  assert.ok(defaultsPatch('default_gain_db', 'abc').error);
});

test('override body: only the named field, null clears, ranges match the server', () => {
  assert.deepEqual(overrideBody('shift', 3), { body: { shift: 3 } });
  assert.deepEqual(overrideBody('tempo_pct', null), { body: { tempo_pct: null } });
  assert.deepEqual(overrideBody('gain_db', '-6'), { body: { gain_db: -6 } });
  assert.ok(overrideBody('shift', 9).error);
  assert.ok(overrideBody('tempo_pct', 20).error);
  assert.deepEqual(OVERRIDE_RANGES.shift, { min: -6, max: 6, integer: true });
});

test('override source labels', () => {
  assert.equal(sourceLabel('override'), 'Your own setting');
  assert.equal(sourceLabel('entry'), 'Set by the setlist owner');
  assert.equal(sourceLabel('derived'), 'From the setlist tuning');
  assert.equal(sourceLabel(null), '');
});

process.exit(failures === 0 ? 0 : 1);
