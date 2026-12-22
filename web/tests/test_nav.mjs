// web/tests/test_nav.mjs — every in-app navigation REPLACES the history entry (web/nav.js).
//
// Chrome for Android takes a screenshot of the page on every new history entry, for the
// back-gesture preview, and that readback now and then holds the next frame off the screen for
// seconds. Measured in the sibling ffantini app (commit ede5413, Galaxy S25, Chrome 159, real
// touches): 41 of 62 navigations froze with pushState, 0 of 62 with replaceState. Paolo's call
// (2026-12-22): replace everywhere; the on-screen ‹ goes up a level, Android's Back leaves the app.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { go, linkClickHandler } from '../nav.js';

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) {
    failed += 1; console.error(`FAIL - ${name}`); console.error(err);
  }
}

function fakeLocation(hash = '#/') {
  return {
    hash,
    replaced: [],
    replace(url) { this.replaced.push(url); },
  };
}

function anchor(href, attrs = {}) {
  return {
    getAttribute(name) { return name === 'href' ? href : (attrs[name] ?? null); },
    hasAttribute(name) { return name in attrs; },
  };
}

function click(a, opts = {}) {
  const ev = {
    button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    defaultPrevented: false, ...opts,
    target: { closest: (sel) => (sel === 'a[href]' ? a : null) },
    prevented: false,
    preventDefault() { this.prevented = true; this.defaultPrevented = true; },
  };
  return ev;
}

test('go() replaces the current entry and never assigns location.hash (which pushes)', () => {
  const loc = fakeLocation('#/');
  go('#/song/x', loc);
  assert.deepEqual(loc.replaced, ['#/song/x']);
  assert.equal(loc.hash, '#/');
});

test('a plain click on an in-app link is turned into a replace', () => {
  const loc = fakeLocation('#/');
  const ev = click(anchor('#/practice/a/b'));
  linkClickHandler(loc)(ev);
  assert.ok(ev.prevented);
  assert.deepEqual(loc.replaced, ['#/practice/a/b']);
});

test('a click on the link to the page already shown does nothing (no hashchange either way)', () => {
  const loc = fakeLocation('#/song/x');
  const ev = click(anchor('#/song/x'));
  linkClickHandler(loc)(ev);
  assert.ok(ev.prevented);
  assert.deepEqual(loc.replaced, []);
});

test('links the browser should handle itself are left alone', () => {
  const loc = fakeLocation('#/');
  const cases = [
    click(anchor('#/x'), { ctrlKey: true }),
    click(anchor('#/x'), { metaKey: true }),
    click(anchor('#/x'), { shiftKey: true }),
    click(anchor('#/x'), { button: 1 }),
    click(anchor('#/x'), { defaultPrevented: true }),
    click(anchor('#/x', { target: '_blank' })),
    click(anchor('#/x', { download: '' })),
    click(anchor('/signin.html')),
    click(anchor('https://example.com/')),
  ];
  for (const ev of cases) {
    linkClickHandler(loc)(ev);
    assert.equal(ev.prevented, false);
  }
  const notALink = click(null);
  linkClickHandler(loc)(notALink);
  assert.equal(notALink.prevented, false);
  assert.deepEqual(loc.replaced, []);
});

test('no screen assigns location.hash: every navigation goes through nav.js', () => {
  const web = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files = [
    ...readdirSync(web).filter((f) => f.endsWith('.js')).map((f) => join(web, f)),
    ...readdirSync(join(web, 'screens')).filter((f) => f.endsWith('.js')).map((f) => join(web, 'screens', f)),
  ];
  const offenders = files.filter((f) => /location\.hash\s*=[^=]|location\.assign\(\s*['"`]#|history\.pushState/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('app.js installs the link handler', () => {
  const web = join(dirname(fileURLToPath(import.meta.url)), '..');
  const app = readFileSync(join(web, 'app.js'), 'utf8');
  assert.match(app, /linkClickHandler\(/);
});

if (failed) process.exitCode = 1;
