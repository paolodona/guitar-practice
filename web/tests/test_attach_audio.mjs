// web/tests/test_attach_audio.mjs — uploading a recording to a song that has none
// (web/attach-audio.js), from the dashboard row and the song's ⋯ menu.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { attachAudio, attachErrorText, chooseAudioFile } from '../attach-audio.js';
import { rowHtml } from '../screens/dashboard.js';
import { songMenuHtml } from '../screens/song-mobile.js';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

await test('posts the file, and only the file, to the song', async () => {
  const calls = [];
  const file = new Blob(['x']);
  await attachAudio('a/b', file, async (path, form) => { calls.push([path, [...form.keys()]]); });
  assert.deepEqual(calls, [['/songs/a%2Fb/audio', ['file']]]);
});

await test('every refusal is a sentence, never an error code', () => {
  const said = (status, body) => attachErrorText({ status, body, message: body.error }, 'Snow');
  assert.match(said(415, { error: 'not_audio' }), /not an audio file/);
  assert.match(said(413, { error: 'quota', used: 1, quota: 2 }), /storage/);
  assert.match(said(413, { error: 'too_large', max_bytes: 200 * 1024 * 1024 }), /200 MB/);
  assert.match(said(409, { error: 'has_audio' }), /already has a recording/);
  assert.match(said(409, { error: 'too_short', duration_s: 65 }), /1:05/);
  assert.match(attachErrorText({ message: 'No connection' }, 'Snow'), /No connection/);
});

await test('the picker resolves the chosen file, or null when cancelled, and cleans up', async () => {
  const picker = (files, event) => {
    const on = {};
    const input = {
      style: {}, files, removed: false,
      addEventListener: (type, fn) => { on[type] = fn; },
      remove() { this.removed = true; },
      click() { on[event](); },
    };
    return { input, doc: { createElement: () => input, body: { append() {} } } };
  };
  const chosen = picker(['f'], 'change');
  assert.equal(await chooseAudioFile(chosen.doc), 'f');
  assert.equal(chosen.input.type, 'file');
  assert.equal(chosen.input.accept, 'audio/*');
  assert.ok(chosen.input.removed);
  const cancelled = picker([], 'cancel');
  assert.equal(await chooseAudioFile(cancelled.doc), null);
  assert.ok(cancelled.input.removed);
});

await test('the row offers Upload to the owner only, and only without a recording', () => {
  const row = { slug: 's', entry_id: 'e', title: 'A "b"', artist: '', needs_audio: true };
  assert.match(rowHtml(row, 1, true), /<button type="button"[^>]*data-attach[^>]*aria-label="Upload a recording of A &quot;b&quot;"/);
  assert.ok(!/data-attach/.test(rowHtml(row, 1, false)));
  assert.ok(!/data-attach/.test(rowHtml({ ...row, needs_audio: false, progress: 0 }, 1, true)));
});

await test('so does the song\'s ⋯ menu', () => {
  assert.match(songMenuHtml({ owned: true, needsAudio: true }), /data-attach/);
  assert.ok(!/data-attach/.test(songMenuHtml({ owned: true, needsAudio: false })));
  assert.ok(!/data-attach/.test(songMenuHtml({ owned: false, needsAudio: true })));
});

await test('a live redraw waits for an upload in progress', () => {
  assert.match(read('../screens/dashboard.js'), /el\.querySelector\('[^']*\[data-attaching\]/);
});

if (failures) process.exit(1);
