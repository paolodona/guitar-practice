// web/tests/test_dashboard_server_side.mjs -- the dashboard's numbers are computed by the server.
//
// They were composed in the browser from 2N+2 requests (web/dashboard-data.js), with the next-up
// formula ported by hand and the next-gig term left out ("an honest omission"). The server now
// answers GET /setlists/{id}/dashboard in one pass with practice.next_up_from itself, so a second
// copy of the arithmetic in JavaScript could only drift. Reads source: mount() needs a DOM.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const path = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel) => readFileSync(path(rel), 'utf8');

test('the browser-side composition is gone', () => {
  assert.ok(!existsSync(path('../dashboard-data.js')), 'web/dashboard-data.js must be deleted');
  assert.ok(!existsSync(path('./test_dashboard_data.mjs')), 'its test goes with it');
});

test('neither app.js nor dashboard.js imports it or calls buildDashboardPayload', () => {
  for (const f of ['../app.js', '../screens/dashboard.js']) {
    const src = read(f);
    assert.ok(!/dashboard-data/.test(src.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')), `${f} imports dashboard-data`);
    assert.ok(!/buildDashboardPayload/.test(src), `${f} still calls buildDashboardPayload`);
  }
});

test('both load the payload with one GET /setlists/{id}/dashboard', () => {
  assert.ok(/get\(`\/setlists\/\$\{encodeURIComponent\([a-zA-Z]+\)\}\/dashboard`\)/.test(read('../app.js')));
  assert.ok(/get\(`\/setlists\/\$\{encodeURIComponent\([a-zA-Z]+\)\}\/dashboard`\)/.test(read('../screens/dashboard.js')));
});

if (failures) process.exit(1);
