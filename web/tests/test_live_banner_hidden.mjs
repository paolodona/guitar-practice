// web/tests/test_live_banner_hidden.mjs -- the practice screen's live-change banner starts hidden.
//
// FOUND LIVE 2026-12-21 (practice.rambass.com): an empty box with a "Dismiss" button sat on
// the practice screen all the time. The banner was hidden with the `hidden` attribute, but its
// inline style said `display:flex`, and author CSS beats the browser's own `[hidden]
// { display: none }`. So `hidden` did nothing and the empty banner was always visible.
//
// Reads the source, like test_mount_tdz.mjs: mount() wants a real DOM.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}

// a Windows checkout may have CRLF; the patterns below are written with bare newlines
const src = readFileSync(fileURLToPath(new URL('../screens/practice.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** The statement that sets liveBanner's inline style. */
function bannerCss() {
  const at = src.indexOf('liveBanner.style.cssText');
  assert.ok(at !== -1, 'liveBanner.style.cssText not found');
  return src.slice(at, src.indexOf(';\n', at));
}

test('the banner does not set display inline, so [hidden] still hides it', () => {
  assert.ok(!/display\s*:/.test(bannerCss()),
    'liveBanner.style.cssText sets display: it overrides the hidden attribute');
});

test('the banner is shown and dismissed by one function that sets display itself', () => {
  assert.match(src, /function setLiveBannerVisible\s*\(/);
  assert.ok(!/liveBanner\.hidden\s*=/.test(src.replace(/function setLiveBannerVisible[\s\S]*?\n  }\n/, '')),
    'only setLiveBannerVisible may toggle liveBanner.hidden');
});

if (failures) process.exit(1);
