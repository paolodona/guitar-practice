// web/tests/test_confirm_dialog.mjs — docs/09 task 3.6: web/confirm.js, the generic
// confirm dialog for the confirm protocol (section 3.3). The DOM dialog itself needs a
// browser and is not exercised here; what is: the words it shows (the count, up to five
// names), and the resend loop (`confirm_affected` = the count, a stale count reopening it
// with the new number, Cancel sending nothing).

import assert from 'node:assert/strict';
import { ConfirmNeeded, ApiError } from '../api.js';
import { confirmModel, namesSentence, withAffected, withConfirm } from '../confirm.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try { await fn(); console.log(`ok - ${name}`); } catch (err) {
      console.error(`FAIL - ${name}`); console.error(err); process.exitCode = 1;
    }
  });
}

const need = (affected, names = []) => new ConfirmNeeded({
  error: 'confirm', affected, names, message: `Removing 'X' affects ${affected} people`,
});

test('the message states the count in plain words and asks once', () => {
  const m = confirmModel(need(3, ['Ana', 'Ben', 'Cleo']), { lead: 'removing this song' });
  assert.equal(m.message, 'You are removing this song for 3 people. Do you really want to do that?');
  assert.equal(m.affected, 3);
  assert.equal(m.cancelLabel, 'Cancel');
  assert.ok(m.confirmLabel.length > 0);
});

test('one person is "1 person", not "1 people"', () => {
  const m = confirmModel(need(1, ['Ana']), { lead: 'deleting this setlist' });
  assert.match(m.message, /for 1 person\./);
  assert.equal(m.detail, 'That includes Ana.');
});

test('names: up to five listed, the rest counted', () => {
  assert.equal(namesSentence(['Ana', 'Ben'], 2), 'Ana and Ben');
  assert.equal(namesSentence(['Ana', 'Ben', 'Cleo'], 3), 'Ana, Ben and Cleo');
  assert.equal(namesSentence(['A', 'B', 'C', 'D', 'E'], 8), 'A, B, C, D, E and 3 others');
  assert.equal(namesSentence(['A', 'B', 'C', 'D', 'E'], 6), 'A, B, C, D, E and 1 other');
  assert.equal(namesSentence([], 4), '');
  // never more than five, even if a server sent more
  assert.equal(namesSentence(['A', 'B', 'C', 'D', 'E', 'F'], 6), 'A, B, C, D, E and 1 other');
});

test('a scope override reads naturally for removing one member', () => {
  const m = confirmModel(need(1, ['Ana']), { lead: 'removing Ana', scope: 'from this setlist', hideNames: true });
  assert.equal(m.message, 'You are removing Ana from this setlist. Do you really want to do that?');
  assert.equal(m.detail, '');
});

test('without a caller lead it falls back to the server message', () => {
  const m = confirmModel(need(2, ['Ana', 'Ben']));
  assert.match(m.message, /Removing 'X' affects 2 people/);
  assert.match(m.message, /Do you really want to do that\?$/);
});

test('withAffected adds confirm_affected only when there is one', () => {
  assert.deepEqual(withAffected({ a: 1 }, undefined), { a: 1 });
  assert.deepEqual(withAffected({ a: 1 }, 3), { a: 1, confirm_affected: 3 });
});

test('no confirmation needed: sent once, never asked', async () => {
  const sent = [];
  const r = await withConfirm(async (n) => { sent.push(n); return { ok: true }; }, {}, async () => { throw new Error('asked'); });
  assert.deepEqual(sent, [undefined]);
  assert.deepEqual(r, { cancelled: false, result: { ok: true } });
});

test('Confirm resends the same request with confirm_affected = the count', async () => {
  const sent = [];
  const asked = [];
  const r = await withConfirm(async (n) => {
    sent.push(n);
    if (n === undefined) throw need(3, ['Ana', 'Ben', 'Cleo']);
    return { ok: true };
  }, { lead: 'removing this song' }, async (m) => { asked.push(m); return true; });
  assert.deepEqual(sent, [undefined, 3]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].affected, 3);
  assert.equal(r.cancelled, false);
  assert.deepEqual(r.result, { ok: true });
});

test('Cancel sends nothing more', async () => {
  const sent = [];
  const r = await withConfirm(async (n) => { sent.push(n); throw need(2, ['Ana', 'Ben']); }, {}, async () => false);
  assert.deepEqual(sent, [undefined]);
  assert.equal(r.cancelled, true);
});

test('a stale count comes back as a fresh 409 and reopens with the new number', async () => {
  const sent = [];
  const counts = [];
  const r = await withConfirm(async (n) => {
    sent.push(n);
    if (n === undefined) throw need(3, ['A', 'B', 'C']);
    if (n === 3) throw need(4, ['A', 'B', 'C', 'D']); // somebody joined meanwhile
    return { ok: true };
  }, { lead: 'removing this song' }, async (m) => { counts.push(m.affected); return true; });
  assert.deepEqual(sent, [undefined, 3, 4]);
  assert.deepEqual(counts, [3, 4]);
  assert.equal(r.cancelled, false);
});

test('cancelling the reopened dialog stops there', async () => {
  const sent = [];
  let round = 0;
  const r = await withConfirm(async (n) => {
    sent.push(n);
    throw need(3 + (n === undefined ? 0 : 1), ['A']);
  }, {}, async () => (round++ === 0));
  assert.deepEqual(sent, [undefined, 3]);
  assert.equal(r.cancelled, true);
});

test('other errors pass straight through (a stale version is not a confirmation)', async () => {
  await assert.rejects(
    withConfirm(async () => { throw new ApiError(409, { error: 'stale', version: 9 }); }, {}, async () => true),
    (err) => err.status === 409 && err.body.error === 'stale',
  );
});

test('a confirmation that never settles is cut off', async () => {
  await assert.rejects(
    withConfirm(async (n) => { throw need((n ?? 0) + 1, []); }, {}, async () => true),
    /keeps changing/,
  );
});

await pending;
