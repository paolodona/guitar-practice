// web/tests/test_changed_notice.mjs — docs/09 task 3.5: web/changed-notice.js, the pure side
// of "Changed since you last looked" and of the live updates. The strip and banner DOM and
// the sockets are not exercised here (no browser); the decisions are.

import assert from 'node:assert/strict';
import {
  noticeView, seenVersionFor, withoutUnseen, liveAction, describeEvent, practiceBanner,
} from '../changed-notice.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failures += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

const ch = (version, summary) => ({ version, summary, kind: 'entry_removed' });

test('no unseen changes: no strip', () => {
  assert.equal(noticeView([]), null);
  assert.equal(noticeView(undefined), null);
});

test('the strip lists the summaries, oldest first, and caps the list', () => {
  const v = noticeView([ch(1, 'Ana added \'A\''), ch(2, 'Ana removed \'B\'')]);
  assert.equal(v.title, 'Changed since you last looked');
  assert.deepEqual(v.lines, ['Ana added \'A\'', 'Ana removed \'B\'']);
  assert.equal(v.more, 0);
  const many = noticeView(Array.from({ length: 8 }, (_, i) => ch(i + 1, `s${i + 1}`)));
  assert.equal(many.lines.length, 5);
  assert.equal(many.more, 3);
  assert.equal(many.moreText, 'and 3 more');
});

test('dismiss posts the highest unseen version', () => {
  assert.equal(seenVersionFor([ch(4, 'a'), ch(7, 'b'), ch(5, 'c')]), 7);
  assert.equal(seenVersionFor([]), null);
});

test('a dismissed strip is cleared locally for that setlist only', () => {
  const lists = [{ id: 's1', unseen_changes: [ch(1, 'x')] }, { id: 's2', unseen_changes: [ch(2, 'y')] }];
  const next = withoutUnseen(lists, 's1');
  assert.deepEqual(next[0].unseen_changes, []);
  assert.equal(next[1].unseen_changes.length, 1);
  assert.equal(lists[0].unseen_changes.length, 1, 'the input is not mutated');
});

test('a live event for the open setlist refreshes the dashboard; another one only the pills', () => {
  assert.equal(liveAction({ setlist_id: 's1' }, 's1'), 'dashboard');
  assert.equal(liveAction({ setlist_id: 's2' }, 's1'), 'setlists');
  assert.equal(liveAction({}, 's1'), 'setlists');
  assert.equal(liveAction({ setlist_id: 's1' }, null), 'setlists');
});

test('an event reads "<actor> <summary>"', () => {
  assert.equal(describeEvent({ actor_display_name: 'Ana', summary: "removed 'Plush'" }), "Ana removed 'Plush'");
  assert.equal(describeEvent({ summary: 'reordered the setlist' }), 'Someone reordered the setlist');
});

const song = { setlistId: 's1', title: 'Plush' };

test('practice banner: this song removed says so, and that the loop keeps playing', () => {
  const b = practiceBanner({ setlist_id: 's1', kind: 'entry_removed', actor_display_name: 'Ana', summary: "removed 'Plush'" }, song);
  assert.match(b.text, /Ana removed this song from the setlist/);
  assert.match(b.text, /Your loop keeps playing/);
});

test('practice banner: another song removed does not concern this screen', () => {
  assert.equal(practiceBanner({ setlist_id: 's1', kind: 'entry_removed', actor_display_name: 'Ana', summary: "removed 'Other'" }, song), null);
});

test('practice banner: defaults, tuning and deletion are shown without stopping anything', () => {
  for (const kind of ['defaults_changed', 'tuning_changed', 'deleted']) {
    const b = practiceBanner({ setlist_id: 's1', kind, actor_display_name: 'Ana', summary: 'did a thing' }, song);
    assert.ok(b, kind);
    assert.match(b.text, /Your loop keeps playing/);
  }
});

test('practice banner: reorders, joins and other setlists are silent', () => {
  for (const kind of ['reordered', 'member_joined', 'member_left', 'renamed', 'entry_added']) {
    assert.equal(practiceBanner({ setlist_id: 's1', kind, summary: 'x' }, song), null, kind);
  }
  assert.equal(practiceBanner({ setlist_id: 'other', kind: 'deleted', summary: 'x' }, song), null);
  assert.equal(practiceBanner({ setlist_id: 's1', kind: 'deleted', summary: 'x' }, { setlistId: null, title: 'Plush' }), null);
});

process.exit(failures === 0 ? 0 : 1);
