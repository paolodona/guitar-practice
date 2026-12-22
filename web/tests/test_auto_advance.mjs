// web/tests/test_auto_advance.mjs -- the "Auto speed-up" switch on the practice screen (2026-12-22).
//
// Paolo showed a short section to a friend and let it loop: auto-confirm counted every lap clean,
// the ladder climbed to the target by itself, and the section was marked done. The switch lets
// each person choose: on (the ladder speeds up by itself, as before) or off (clean reps still
// count, the screen says when a speed is earned, and only the person moves the speed).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const src = strip(read('../screens/practice.js'));
const { ACTIONS } = await import('../actions.js');
const { KEY_MAP } = await import('../keys.js');
const { saveAutoAdvance, nextSpeedHtml } = await import('../screens/practice.js');

await test('one action, reached by the switch and by a key, like the metronome', () => {
  assert.deepEqual(ACTIONS.auto_advance_toggle, { label: 'Auto speed-up', cc: null });
  assert.equal(KEY_MAP.a, 'auto_advance_toggle');
  assert.match(src, /auto_advance_toggle\(\) \{ toggleAutoAdvance\(\); \}/);
  assert.match(src, /data-auto-advance-toggle[^>]*aria-pressed/);
  assert.match(src, /dispatch\('auto_advance_toggle', 'ui'\)/);
});

await test('the ladder starts from the person\'s own setting, on unless it says off', () => {
  assert.match(src, /autoAdvance: payload\.auto_advance !== false/);
});

await test('saving rewrites the whole defaults group (the server replaces a group it is sent)', async () => {
  const calls = [];
  const fake = {
    get: async (p) => { calls.push(['get', p]); return { defaults: { start_speed: 50, reps_to_advance: 4, auto_advance: true } }; },
    put: async (p, body) => { calls.push(['put', p, body]); return body; },
  };
  await saveAutoAdvance(false, fake);
  assert.deepEqual(calls, [
    ['get', '/me/settings'],
    ['put', '/me/settings', { defaults: { start_speed: 50, reps_to_advance: 4, auto_advance: false } }],
  ]);
});

await test('the line under the numbers says who moves the speed', () => {
  assert.equal(nextSpeedHtml({ next: 65, remaining: 2, auto: true, ready: false, compact: false }),
    'Next speed <span class="p-accent">65%</span> after 2 more clean reps');
  assert.equal(nextSpeedHtml({ next: 65, remaining: 1, auto: false, ready: false, compact: false }),
    'Ready for <span class="p-accent">65%</span> after 1 more clean rep');
  assert.equal(nextSpeedHtml({ next: 65, remaining: 0, auto: false, ready: true, compact: false }),
    'Ready for <span class="p-accent">65%</span>: tap Faster when you want it');
  assert.equal(nextSpeedHtml({ next: null, remaining: 0, auto: false, ready: false, compact: false }),
    'Already at target speed');
  assert.equal(nextSpeedHtml({ next: null, remaining: 0, auto: true, ready: false, compact: true }), '',
    'a phone already says "at target" under the reps');
});

if (failures) process.exit(1);
