// web/tests/test_route_error.mjs — docs/11 A: the router never leaves a blank page.
//
// Before, route() let a failed loadPayload() or a throwing mount() propagate as an unhandled
// rejection: in a browser that is an empty <div> and one console line (test_mount_tdz.mjs's
// "FOUND LIVE 2026-09-12" is exactly that, on a phone it was a dead screen). Now it draws
// "Couldn't load this page" with the message in small text, a Reload button and a way back to
// the setlists -- and still console.errors the error, so it stays loud for whoever debugs.
// "No such page" is drawn the same way.
//
// No DOM here: the screen root, `document` and `location` are stubbed, and test routes are put
// at the front of the exported ROUTES table (the same table matchRoute reads).

import assert from 'node:assert/strict';
import { ApiError } from '../api.js';
import { ROUTES, route, routeErrorHtml, routeErrorDetail } from '../app.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try { await fn(); console.log(`ok - ${name}`); } catch (err) {
      console.error(`FAIL - ${name}`); console.error(err); process.exitCode = 1;
    }
  });
}

// ---- stubs ---------------------------------------------------------------------------------
const reloadButton = {
  handlers: [],
  addEventListener(type, fn) { if (type === 'click') this.handlers.push(fn); },
};
const homeLink = {
  handlers: [],
  addEventListener(type, fn) { if (type === 'click') this.handlers.push(fn); },
};
const root = {
  innerHTML: '',
  set textContent(v) { this.innerHTML = String(v); },
  get textContent() { return this.innerHTML; },
  querySelector(sel) {
    if (sel === '[data-route-reload]') return this.innerHTML.includes('data-route-reload') ? reloadButton : null;
    if (sel === '[data-route-home]') return this.innerHTML.includes('data-route-home') ? homeLink : null;
    return null;
  },
};
let reloads = 0;
globalThis.document = { getElementById: (id) => (id === 'screen-root' ? root : null) };
globalThis.location = { hash: '#/', reload() { reloads += 1; }, assign() {}, pathname: '/' };

let unmounted = 0;
ROUTES.unshift(
  {
    pattern: /^\/t-payload-fails$/,
    loadModule: async () => ({ mount() { throw new Error('mount must not run'); } }),
    loadPayload: async () => { throw new ApiError(500, { error: 'database is <locked>' }); },
  },
  {
    pattern: /^\/t-mount-throws$/,
    loadModule: async () => ({ mount() { throw new ReferenceError("Cannot access 'x' before initialization"); } }),
    loadPayload: async () => ({}),
  },
  {
    pattern: /^\/t-not-found$/,
    loadModule: async () => ({ mount() {} }),
    loadPayload: async () => { throw new ApiError(404, { error: 'not_found' }); },
  },
  {
    pattern: /^\/t-ok$/,
    loadModule: async () => ({ mount(el) { el.innerHTML = '<p>fine</p>'; return () => { unmounted += 1; }; } }),
    loadPayload: async () => ({}),
  },
);

/** Run route() at *hash*, capturing what console.error was given. */
async function go(hash) {
  location.hash = hash;
  const logged = [];
  const original = console.error;
  console.error = (...args) => { logged.push(args); };
  try {
    await route();
  } finally {
    console.error = original;
  }
  return logged;
}

// ---- tests ---------------------------------------------------------------------------------
test('a failed payload draws "Couldn\'t load this page" with the message, Reload and Back to setlists', async () => {
  const logged = await go('#/t-payload-fails');
  assert.match(root.innerHTML, /data-route-error/);
  assert.match(root.innerHTML, /Couldn\u2019t load this page/);
  assert.match(root.innerHTML, /database is &lt;locked&gt;/, 'the message is shown, escaped');
  assert.match(root.innerHTML, /data-route-reload/);
  assert.match(root.innerHTML, /href="#\/"[^>]*>Back to setlists</);
  assert.equal(logged.length, 1, 'the error is still console.error\'d');
  assert.ok(logged[0].some((a) => a instanceof ApiError));
});

test('Reload reloads the page', async () => {
  await go('#/t-payload-fails');
  const before = reloads;
  reloadButton.handlers.at(-1)();
  assert.equal(reloads, before + 1);
});

test('a mount() that throws is caught the same way (route() resolves, it does not reject)', async () => {
  const logged = await go('#/t-mount-throws');
  assert.match(root.innerHTML, /Couldn\u2019t load this page/);
  assert.match(root.innerHTML, /Cannot access &#39;x&#39; before initialization/);
  assert.equal(logged.length, 1);
});

test('a 404 says what it can mean (every denial is a 404)', async () => {
  await go('#/t-not-found');
  assert.match(root.innerHTML, /deleted, or it is not shared with you/);
  assert.equal(routeErrorDetail(new ApiError(404, { error: 'not_found' })),
    'Not found: it may have been deleted, or it is not shared with you.');
  assert.equal(routeErrorDetail(new Error('boom')), 'boom');
});

test('"No such page" is drawn in the same style, with the way back and no Reload', async () => {
  const logged = await go('#/nowhere/at/all');
  assert.match(root.innerHTML, /data-route-error/);
  assert.match(root.innerHTML, /No such page/);
  assert.match(root.innerHTML, /#\/nowhere\/at\/all/);
  assert.match(root.innerHTML, /Back to setlists/);
  assert.doesNotMatch(root.innerHTML, /data-route-reload/);
  assert.equal(logged.length, 0, 'an unknown address is not an error worth a console line');
});

test('a screen that mounted fine is unmounted on the next navigation, then the error page replaces it', async () => {
  await go('#/t-ok');
  assert.equal(root.innerHTML, '<p>fine</p>');
  await go('#/t-payload-fails');
  assert.equal(unmounted, 1);
  assert.match(root.innerHTML, /Couldn\u2019t load this page/);
});

test('"Back to setlists" works when the page that failed is the setlists page itself', async () => {
  // href="#/" while already at #/ fires no hashchange, so the link must route by itself.
  let attempts = 0;
  const failingHome = {
    pattern: /^\/$/,
    loadModule: async () => ({ mount(el) { el.innerHTML = '<p>setlists</p>'; } }),
    loadPayload: async () => { attempts += 1; if (attempts === 1) throw new ApiError(500, { error: 'busy' }); return {}; },
  };
  ROUTES.unshift(failingHome);
  try {
    await go('#/');
    assert.match(root.innerHTML, /Couldn\u2019t load this page/);
    let prevented = false;
    homeLink.handlers.at(-1)({ preventDefault() { prevented = true; } });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(prevented);
    assert.equal(attempts, 2, 'it routed again');
    assert.equal(root.innerHTML, '<p>setlists</p>');
    // from any other page the link is a real navigation: hashchange routes it, the handler stays out
    await go('#/t-payload-fails');
    let prevented2 = false;
    homeLink.handlers.at(-1)({ preventDefault() { prevented2 = true; } });
    assert.equal(prevented2, false);
  } finally {
    ROUTES.splice(ROUTES.indexOf(failingHome), 1);
  }
});

test('the error page is built from ui.css\'s shared components, not its own inline copy', () => {
  const html = routeErrorHtml({ title: 'x', detail: 'y', reload: true });
  assert.match(html, /class="ui-page"/);
  assert.match(html, /class="ui-card"/);
  assert.match(html, /class="ui-btn ui-btn--primary" data-route-reload/);
  assert.match(html, /class="ui-btn" data-route-home/);
  assert.doesNotMatch(html, /border-radius|background:/);
});

test('routeErrorHtml escapes the title and detail', () => {
  const html = routeErrorHtml({ title: '<b>x</b>', detail: '"y" & z' });
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, /&quot;y&quot; &amp; z/);
});

await pending;
