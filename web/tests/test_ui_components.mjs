// web/tests/test_ui_components.mjs — docs/11 B, "Shared components".
//
//  * web/ui.css holds the app's one set of components (page, top bar, rows, sheets, buttons,
//    cards, fields, labels, menu), mobile-first: the base rules ARE the phone look, and wide
//    screens add to them under WIDE_QUERY;
//  * web/mobile.css is split: practice, dashboard and song rules each live in their own file
//    under web/css/, so later phases edit disjoint files;
//  * the three small screens (setlist share, devices, progress) are built from those classes:
//    no injected <style>, no inline layout, no position-based (nth-child) phone overrides, and
//    progress's table is real markup (labels in the DOM, not ::before content).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { barHtml, escapeHtml } from '../ui.js';
import { sectionRowHtml, sectionHeadHtml } from '../screens/progress.js';

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (err) { failures += 1; console.error(`FAIL - ${name}`); console.error(err); }
}
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

test('index.html links tokens, ui, the global mobile rules and the three screen sheets, in that order', () => {
  const html = read('../index.html');
  const order = ['/web/tokens.css', '/web/ui.css', '/web/mobile.css', '/web/css/practice.css',
    '/web/css/dashboard.css', '/web/css/song.css', '/web/css/progress.css'];
  let at = -1;
  for (const href of order) {
    const i = html.indexOf(`<link rel="stylesheet" href="${href}">`);
    assert.ok(i > at, `${href} linked, after the previous one`);
    at = i;
  }
});

test('ui.css defines every shared component', () => {
  const css = strip(read('../ui.css'));
  for (const cls of ['ui-page', 'ui-col', 'ui-bar', 'ui-back', 'ui-title', 'ui-title-name', 'ui-title-sub', 'ui-more',
    'ui-bar-end', 'ui-section', 'ui-row', 'ui-row-main', 'ui-row-name', 'ui-row-sub', 'ui-sheet-back', 'ui-sheet',
    'ui-sheet-head', 'ui-sheet-body', 'ui-btn', 'ui-btn--primary', 'ui-btn--danger', 'ui-btn--ghost', 'ui-btn--block',
    'ui-card', 'ui-field', 'ui-lbl', 'ui-sub', 'ui-err', 'ui-badge', 'ui-chip', 'ui-menu', 'ui-menu-item',
    'ui-cmd', 'ui-code', 'ui-dot']) {
    assert.ok(new RegExp(`\\.${cls}(?![\\w-])`).test(css), `.${cls}`);
  }
  assert.match(css, /\.ui-btn \{[^}]*min-height: 44px/, 'buttons are thumb-sized');
  assert.match(css, /\.ui-back, \.ui-more \{[^}]*width: 44px; height: 44px/);
  assert.match(css, /\.ui-field \{[^}]*font-size: 16px/, '16px on phones, so iOS does not zoom on focus');
  assert.match(css, /safe-area-inset-top/);
  // a classed element toggled with .hidden really hides: the browser's own [hidden] rule loses
  // to `.ui-btn { display: inline-flex }`, which left the wizard's Back button showing on step 1
  assert.match(css, /\[class\]\[hidden\] \{ display: none; \}/);
  assert.match(css, /clamp\(12px, [^)]+, 44px\)/, 'the page margin grows from 12px to 44px');
  assert.ok(!/!important/.test(css), 'shared components win by being the only rule, not by force');
  assert.ok(!/nth-child/.test(css));
});

test('ui.css is mobile-first: it only adds rules for wide screens, never for phones', () => {
  const css = strip(read('../ui.css'));
  const queries = [...css.matchAll(/@media\s*([^{]+)\{/g)].map((m) => m[1].trim());
  assert.ok(queries.length >= 1);
  for (const q of queries) assert.equal(q, '(min-width: 761px) and (min-height: 501px)');
  // on a wide screen a sheet is a centred dialog, not a bottom sheet
  const wide = css.slice(css.indexOf('@media'));
  assert.match(wide, /\.ui-sheet-back \{[^}]*align-items: center/);
});

test('the split: mobile.css keeps only global rules; each screen owns one file', () => {
  const mobile = strip(read('../mobile.css'));
  assert.ok(!/\.p-|\.compact|\.ws-practice/.test(mobile), 'no practice rules left in mobile.css');
  assert.ok(!/\.d-|\.ws-dash/.test(mobile), 'no dashboard rules left in mobile.css');
  assert.ok(!/\.s-|\[data-delete-song\]/.test(mobile), 'no song rules left in mobile.css');
  assert.ok(!/\.ws-share|\.ws-dev|\.ws-prog|\.pg-|\.prow/.test(mobile), 'the small screens no longer need overrides');
  assert.match(strip(read('../css/practice.css')), /\.p-foot \{ display: grid;/); // mobile-first since docs/11 D
  assert.match(strip(read('../css/dashboard.css')), /\.ws-dash \.row/);
  assert.match(strip(read('../css/song.css')), /\.s-root/);
  assert.ok(!/\.p-|\.s-root|\.ws-dash/.test(strip(read('../css/progress.css'))));
});

test('the three small screens use the shared bar and classes, with no style injection', () => {
  for (const f of ['../screens/setlist-share.js', '../screens/devices.js', '../screens/progress.js']) {
    const src = read(f);
    assert.ok(/barHtml\(\{/.test(src), `${f}: the shared top bar`);
    assert.ok(/class="ui-page/.test(src), `${f}: the shared page`);
    assert.ok(!/ensureStyle|createElement\('style'\)/.test(src), `${f}: no injected stylesheet`);
    assert.ok(!/padding:\d+px \d+px/.test(src), `${f}: no inline page padding sized for a wide window`);
  }
  const css = strip(read('../ui.css')) + strip(read('../mobile.css')) + strip(read('../css/progress.css'));
  assert.ok(!/::before[^{]*\{[^}]*content:\s*'[A-Z]/.test(css), 'no labels injected with ::before');
});

test('barHtml: a 44px back link, a title and a sub line, escaped; optional ⋯ and an end slot', () => {
  const html = barHtml({ back: '#/', backLabel: 'Back to setlists', title: 'A & B', sub: '<you>' });
  assert.match(html, /^<header class="ui-bar">/);
  assert.match(html, /<a class="ui-back" href="#\/" aria-label="Back to setlists" title="Back to setlists">&#8249;<\/a>/);
  assert.match(html, /<div class="ui-title"><div class="ui-title-name">A &amp; B<\/div><div class="ui-title-sub">&lt;you&gt;<\/div><\/div>/);
  assert.ok(!/ui-more/.test(html) && !/ui-bar-end/.test(html));
  const full = barHtml({ back: '#/x', title: 'T', more: 'data-more', end: '<b>chips</b>' });
  assert.match(full, /<button class="ui-more" type="button" data-more aria-label="More">&#8943;<\/button>/);
  assert.match(full, /<div class="ui-bar-end"><b>chips<\/b><\/div>/);
  assert.ok(!/ui-title-sub/.test(full), 'no empty sub line');
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

test('progress: one row is a card on a phone and a table row on a wide screen, labels in the markup', () => {
  const row = sectionRowHtml('song-a', {
    id: 'solo', name: 'Solo <1>', target_speed: 100, reps: 12, best_sustained: 85, reached: 0.85,
    days_since: 3, cold: false, series: [['2026-12-01', 60], ['2026-12-02', 85]],
  });
  assert.match(row, /class="pg-row"/);
  assert.match(row, /href="#\/practice\/song-a\/solo"/);
  assert.match(row, /Solo &lt;1&gt;/);
  for (const [label, value] of [['Reps', '12'], ['Best', '85%'], ['Target', '100%'], ['Last', '3 days']]) {
    assert.match(row, new RegExp(`<dt class="pg-k">${label}</dt><dd class="pg-v[^"]*"[^>]*>${value}</dd>`), label);
  }
  assert.match(row, /85% of target/);
  const head = sectionHeadHtml();
  assert.match(head, /class="pg-row pg-row--head"/);
  assert.match(head, /aria-hidden="true"/);
  const css = strip(read('../css/progress.css'));
  assert.match(css, /\.pg-row--head \{[^}]*display: none/, 'no table header on a phone');
  assert.match(css, /\.pg-k \{/);
});

test('progress copy survives the rebuild', () => {
  const src = read('../screens/progress.js');
  assert.match(src, />Up to speed</);
  assert.match(src, />Getting rusty</);
  assert.match(src, /'getting rusty'/);
});

if (failures) process.exitCode = 1;
