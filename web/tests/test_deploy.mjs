// web/tests/test_deploy.mjs -- a tab open across a deploy picks up the new code (2026-12-22).
//
// Found in production: a tab opened on the practice screen before a deploy had the OLD
// song-mobile.js in its module map; going to a song page then fetched the NEW song.js, which
// imports `listTapAction` from it, and the screen failed with "does not provide an export named".
// A browser keeps every module it has loaded until the page reloads, so a soft (hash) navigation
// can mix two deploys. web/deploy.js notices a new deploy and makes the next screen change a full
// load; if a screen still fails to load its code, the router reloads once by itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createDeployWatch, isStaleCodeError, claimReload, CHECK_EVERY_MS, RELOAD_GUARD_MS,
} from '../deploy.js';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const app = strip(readFileSync(new URL('../app.js', import.meta.url), 'utf8'));

function fakeServer(refs) {
  let i = 0; let calls = 0;
  return {
    fetchRef: async () => { calls += 1; const r = refs[Math.min(i, refs.length - 1)]; i += 1; if (r instanceof Error) throw r; return r; },
    get calls() { return calls; },
  };
}

await test('a new git_ref on the server marks this page stale; the same one does not', async () => {
  let t = 0;
  const srv = fakeServer(['aaa', 'aaa', 'bbb']);
  const w = createDeployWatch({ fetchRef: srv.fetchRef, now: () => t });
  await w.boot();
  t += CHECK_EVERY_MS; assert.equal(await w.check(), false);
  t += CHECK_EVERY_MS; assert.equal(await w.check(), true);
  assert.equal(w.isStale(), true);
});

await test('the server is asked at most once a minute, and stale stays stale without asking again', async () => {
  let t = 0;
  const srv = fakeServer(['aaa', 'bbb']);
  const w = createDeployWatch({ fetchRef: srv.fetchRef, now: () => t });
  await w.boot();
  assert.equal(await w.check(), false, 'inside the minute: no request');
  assert.equal(srv.calls, 1);
  t += CHECK_EVERY_MS;
  assert.equal(await w.check(), true);
  t += CHECK_EVERY_MS * 5;
  await w.check();
  assert.equal(srv.calls, 2);
});

await test('two checks at once share one request', async () => {
  let t = 0;
  const srv = fakeServer(['aaa', 'bbb']);
  const w = createDeployWatch({ fetchRef: srv.fetchRef, now: () => t });
  await w.boot();
  t += CHECK_EVERY_MS;
  const [a, b] = await Promise.all([w.check(), w.check()]);
  assert.deepEqual([a, b], [true, true]);
  assert.equal(srv.calls, 2);
});

await test('checkWithin never holds a screen change up past its limit; a slow answer counts next time', async () => {
  let t = 0;
  let release;
  const slow = new Promise((r) => { release = r; });
  let n = 0;
  const w = createDeployWatch({ fetchRef: () => (n++ === 0 ? Promise.resolve('aaa') : slow), now: () => t });
  await w.boot();
  t += CHECK_EVERY_MS;
  const started = Date.now();
  assert.equal(await w.checkWithin(30), false);
  assert.ok(Date.now() - started < 500, 'returned at the limit');
  release('bbb');
  await slow; await Promise.resolve();
  assert.equal(w.isStale(), true, 'the late answer still lands');
});

await test('an unreachable server is never a reason to reload', async () => {
  let t = 0;
  const srv = fakeServer([new Error('offline'), 'aaa', new Error('offline'), 'aaa']);
  const w = createDeployWatch({ fetchRef: srv.fetchRef, now: () => t });
  await w.boot(); // failed: the first answer that does come is adopted as this page's version
  t += CHECK_EVERY_MS; assert.equal(await w.check(), false);
  t += CHECK_EVERY_MS; assert.equal(await w.check(), false, 'a failed check is not a change');
  t += CHECK_EVERY_MS; assert.equal(await w.check(), false);
});

await test('which load failures mean "this page holds an older deploy\'s code"', () => {
  const se = new SyntaxError("The requested module './song-mobile.js' does not provide an export named 'listTapAction'");
  assert.equal(isStaleCodeError(se, true), true, 'Chrome, the production case');
  assert.equal(isStaleCodeError(new TypeError('Failed to fetch dynamically imported module: https://x/web/screens/song.js'), true), true);
  assert.equal(isStaleCodeError(new TypeError('error loading dynamically imported module'), true), true, 'Firefox');
  assert.equal(isStaleCodeError(new TypeError('Importing a module script failed.'), true), true, 'Safari');
  assert.equal(isStaleCodeError(new TypeError('Failed to fetch dynamically imported module: x'), false), false,
    'offline: a reload would only swap the error for the browser\'s own');
  const notFound = Object.assign(new Error('Not found'), { status: 404 });
  assert.equal(isStaleCodeError(notFound, true), false, 'an API error is not stale code');
  assert.equal(isStaleCodeError(new TypeError("Cannot read properties of undefined (reading 'x')"), true), false, 'a real bug is shown, not hidden by a reload');
  assert.equal(isStaleCodeError(null, true), false);
});

await test('the automatic reload happens once: a second failure soon after shows the error page', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  let t = 1_000_000;
  assert.equal(claimReload(storage, () => t), true);
  t += 1000;
  assert.equal(claimReload(storage, () => t), false, 'no reload loop');
  t += RELOAD_GUARD_MS;
  assert.equal(claimReload(storage, () => t), true, 'a later deploy gets its own reload');
  assert.equal(claimReload(null, () => t), false, 'no storage (private mode): never reload automatically');
});

await test('app.js: a stale page does a full load at the next screen change, and a stale-code failure reloads once', () => {
  assert.match(app, /import \{[^}]*createDeployWatch[^}]*\} from '\.\/deploy\.js'/);
  // route(): ask (bounded wait) before leaving the current screen, then a full load when stale
  assert.match(app, /await deployWatch\.checkWithin\(/);
  assert.match(app, /if \(deployWatch\.isStale\(\)\) \{\s*globalThis\.location\.reload\(\);\s*return;/);
  // the catch: reload once instead of the error page
  assert.match(app, /isStaleCodeError\(err, [^)]*\) && claimReload\(/);
  // a tab coming back to the front asks too (a phone left on the practice screen)
  assert.match(app, /visibilitychange[\s\S]{0,200}deployWatch\.check\(\)/);
  assert.match(app, /deployWatch\.boot\(\)/);
});

if (failures) process.exit(1);
