// web/tests/test_confirm_dialog.mjs — docs/09 task 3.6: web/confirm.js, the generic
// confirm dialog for the confirm protocol (section 3.3). The DOM dialog itself needs a
// browser and is not exercised here; what is: the words it shows (the count, up to five
// names), and the resend loop (`confirm_affected` = the count, a stale count reopening it
// with the new number, Cancel sending nothing).

import assert from 'node:assert/strict';
import { ConfirmNeeded, ApiError } from '../api.js';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  confirmModel, namesSentence, withAffected, withConfirm, confirmOnce, dialogModel,
} from '../confirm.js';
import { songDeleteAudience, deleteSong, deleteSongErrorText } from '../song-delete.js';
import { othersAffected, removalModel } from '../screens/dashboard.js';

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

// ---- docs/11 A: ONE dialog everywhere, and every destructive action asked exactly once -------

test('dialogModel: a question has Confirm and Cancel, a notice has one OK', () => {
  const q = dialogModel({ title: 'Delete this section', body: 'Gone for good?', confirmLabel: 'Delete section' });
  assert.equal(q.title, 'Delete this section');
  assert.equal(q.message, 'Gone for good?');
  assert.equal(q.confirmLabel, 'Delete section');
  assert.equal(q.cancelLabel, 'Cancel');
  assert.equal(q.danger, true, 'a question is destructive unless it says otherwise');
  assert.equal(dialogModel({ body: 'x', danger: false }).danger, false);
  const a = dialogModel({ body: 'Could not delete', alert: true });
  assert.equal(a.cancelLabel, null, 'a notice has no Cancel');
  assert.equal(a.confirmLabel, 'OK');
  assert.equal(a.danger, false);
});

test('withConfirm: a count already agreed to (startAffected) goes out on the first try', async () => {
  const sent = [];
  const r = await withConfirm(async (n) => { sent.push(n); return 'done'; }, { startAffected: 2 }, async () => { throw new Error('asked'); });
  assert.deepEqual(sent, [2]);
  assert.equal(r.result, 'done');
  const zero = [];
  await withConfirm(async (n) => { zero.push(n); }, { startAffected: 0 }, async () => true);
  assert.deepEqual(zero, [undefined], 'nobody else affected: nothing is sent');
});

test('confirmOnce: asks once, then the request carries the count -- no second question', async () => {
  const asked = [];
  const sent = [];
  const out = await confirmOnce(
    async (n) => { sent.push(n); if (n !== 2) throw need(2, ['Ana', 'Ben']); return 'ok'; },
    { model: dialogModel({ body: 'Remove it?' }), expected: 2, ctx: { lead: 'removing it' } },
    async (m) => { asked.push(m.message); return true; },
  );
  assert.deepEqual(asked, ['Remove it?'], 'exactly one question');
  assert.deepEqual(sent, [2]);
  assert.equal(out.cancelled, false);
});

test('confirmOnce: alone, one plain question and nothing extra sent', async () => {
  const asked = [];
  const sent = [];
  await confirmOnce(async (n) => { sent.push(n); }, { model: dialogModel({ body: 'Delete?' }), expected: 0 },
    async (m) => { asked.push(m); return true; });
  assert.equal(asked.length, 1);
  assert.deepEqual(sent, [undefined]);
});

test('confirmOnce: Cancel sends nothing at all', async () => {
  const sent = [];
  const out = await confirmOnce(async (n) => { sent.push(n); }, { model: dialogModel({ body: 'Delete?' }), expected: 3 }, async () => false);
  assert.deepEqual(sent, []);
  assert.equal(out.cancelled, true);
});

test('confirmOnce: a count that changed meanwhile asks again, with the server\'s number', async () => {
  const counts = [];
  const sent = [];
  await confirmOnce(
    async (n) => { sent.push(n); if (n !== 3) throw need(3, ['A', 'B', 'C']); },
    { model: dialogModel({ body: 'Remove it?' }), expected: 2 },
    async (m) => { counts.push(m.affected ?? 'plain'); return true; },
  );
  assert.deepEqual(counts, ['plain', 3]);
  assert.deepEqual(sent, [2, 3]);
});

test('song delete: the other people are worked out first and named in the ONE question', async () => {
  const gets = {
    '/setlists': [
      { id: 'mine', member_count: 1 },
      { id: 'band', member_count: 3 },
      { id: 'other-band', member_count: 2 },
    ],
    '/setlists/band/dashboard': { rows: [{ slug: 'song-1' }, { slug: 'song-2' }] },
    '/setlists/band/members': [
      { user_id: 'me', display_name: 'Paolo', me: true },
      { user_id: 'u2', display_name: 'ben' },
      { user_id: 'u3', display_name: 'Ana' },
    ],
    '/setlists/other-band/dashboard': { rows: [{ slug: 'song-9' }] },
  };
  const fetched = [];
  const get = async (p) => { fetched.push(p); if (!(p in gets)) throw new Error(`unexpected GET ${p}`); return gets[p]; };
  const audience = await songDeleteAudience('song-1', get);
  assert.deepEqual(audience, { count: 2, names: ['Ana', 'ben'] });
  assert.ok(!fetched.includes('/setlists/mine/dashboard'), 'a setlist nobody else is in is not read');
  assert.ok(!fetched.includes('/setlists/other-band/members'), 'a shared setlist without the song adds nobody');

  const asked = [];
  const sent = [];
  const del = async (path, body) => { sent.push([path, body]); return null; };
  const out = await deleteSong({ songId: 'song-1', title: 'Snow', get, del }, async (m) => { asked.push(m); return true; });
  assert.equal(out.cancelled, false);
  assert.equal(asked.length, 1, 'asked exactly once');
  assert.match(asked[0].message, /Delete "Snow"\?/);
  assert.equal(asked[0].detail, 'It is also removed for 2 people: Ana and ben.');
  assert.deepEqual(sent, [['/songs/song-1', { confirm_affected: 2 }]]);
});

test('song delete: nobody else affected is one plain question and a plain DELETE', async () => {
  const asked = [];
  const sent = [];
  const get = async () => [{ id: 'mine', member_count: 1 }];
  await deleteSong({ songId: 's', title: 'X', get, del: async (p, b) => { sent.push([p, b]); } },
    async (m) => { asked.push(m); return true; });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].detail, '');
  assert.deepEqual(sent, [['/songs/s', undefined]]);
});

test('song delete: a failed look-up still asks (once), and the server\'s 409 is then the second', async () => {
  const asked = [];
  const sent = [];
  const get = async () => { throw new Error('offline'); };
  await deleteSong({
    songId: 's', title: 'X', get,
    del: async (p, b) => { sent.push(b); if (!b) throw need(1, ['Ana']); },
  }, async (m) => { asked.push(m.affected ?? 'plain'); return true; });
  assert.deepEqual(asked, ['plain', 1]);
  assert.deepEqual(sent, [undefined, { confirm_affected: 1 }]);
});

test('song delete: Cancel deletes nothing', async () => {
  const sent = [];
  const out = await deleteSong({ songId: 's', title: 'X', get: async () => [], del: async () => { sent.push(1); } }, async () => false);
  assert.equal(out.cancelled, true);
  assert.deepEqual(sent, []);
});

test('deleteSongErrorText: the old in_shared_setlist answer still reads well', () => {
  assert.match(deleteSongErrorText(new ApiError(409, { error: 'in_shared_setlist' }), 'X'), /Take it out of that setlist first/);
  assert.equal(deleteSongErrorText(new Error('boom'), 'X'), 'Could not delete "X": boom');
});

test('setlist removal and deletion: one question that carries the count of OTHER people', async () => {
  assert.equal(othersAffected(1), 0);
  assert.equal(othersAffected(undefined), 0);
  assert.equal(othersAffected(4), 3);
  const alone = removalModel('entry', { title: 'Snow', others: 0 });
  assert.equal(alone.message, 'Remove "Snow" from this setlist? The song stays in your library.');
  assert.match(removalModel('entry', { title: 'Snow', others: 1 }).message, /removed for 1 other person too\.$/);
  assert.match(removalModel('setlist', { name: 'Gig', others: 2 }).message, /2 other people lose it too\.$/);
  assert.match(removalModel('setlist', { name: 'Gig', others: 1 }).message, /1 other person loses it too\.$/);
});

test('no window.confirm / window.alert anywhere in the app: one dialog (web/confirm.js)', () => {
  const dirs = ['..', '../screens'];
  for (const dir of dirs) {
    const abs = fileURLToPath(new URL(`${dir}/`, import.meta.url));
    for (const name of readdirSync(abs).filter((f) => f.endsWith('.js'))) {
      const src = readFileSync(`${abs}${name}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      assert.ok(!/\b(window|globalThis)\.(confirm|alert|prompt)\s*\(/.test(src), `${dir}/${name} still calls a native confirm/alert/prompt`);
      assert.ok(!/(^|[^.\w])(confirm|alert)\s*\(/m.test(src) || name === 'ladder.js',
        `${dir}/${name} calls a bare confirm()/alert()`);
    }
  }
});

test('double-clicking a lane tile\'s name opens the edit form, not window.prompt', () => {
  const src = readFileSync(fileURLToPath(new URL('../sections.js', import.meta.url)), 'utf8');
  assert.match(src, /addEventListener\('dblclick'[\s\S]{0,120}select\(section\.id\);\s*handlers\.onRename\?\.\(section\.id\)/);
  const song = readFileSync(fileURLToPath(new URL('../screens/song.js', import.meta.url)), 'utf8');
  assert.match(song, /onRename: \(id\) => openEdit\(id\)/);
});

test('leaving a setlist asks through the one dialog, not an inline card of its own', () => {
  const src = readFileSync(fileURLToPath(new URL('../screens/setlist-share.js', import.meta.url)), 'utf8');
  assert.ok(!/data-leave-cancel|data-leave-confirm|state\.leaving/.test(src), 'the inline Stay / Leave card is gone');
  assert.match(src, /data-leave>Leave this setlist</);
  assert.match(src, /await confirmDialog\(\{\s*title: 'Leave this setlist\?'/);
});

test('dashboard removals and both song screens no longer ask before the 409 flow', () => {
  const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const dash = read('../screens/dashboard.js');
  assert.ok(!/alone && /.test(dash), 'the old "plain ask when alone, 409 ask when shared" split is gone');
  assert.equal((dash.match(/confirmOnce\(/g) || []).length, 2, 'entry removal and setlist delete both use confirmOnce');
  // docs/11 C: one song screen. song-mobile.js only draws its pieces; song.js does the delete.
  assert.ok(!/deleteSong|withConfirm\(/.test(read('../screens/song-mobile.js')), 'song-mobile.js deletes nothing itself');
  for (const screen of ['../screens/song.js']) {
    const src = read(screen);
    assert.ok(/deleteSong\(\{ songId: slug, title: payload\.title, get, del \}\)/.test(src), `${screen} deletes through song-delete.js`);
    assert.ok(!/withConfirm\(/.test(src), `${screen} must not run its own 409 loop beside it`);
  }
});

await pending;
