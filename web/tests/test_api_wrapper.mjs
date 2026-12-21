// web/tests/test_api_wrapper.mjs — docs/09 task 1.7: web/api.js, the one fetch wrapper.
// Plain node script like its neighbours (`node web/tests/test_api_wrapper.mjs`); it
// stubs globalThis.fetch and globalThis.location, the only two things api.js touches.

import assert from 'node:assert/strict';
import { api, ApiError, ConfirmNeeded } from '../api.js';

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      console.error(`FAIL - ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  });
}

function stub({ status = 200, body = {}, contentType = 'application/json' } = {}, path = '/') {
  const calls = [];
  const assigned = [];
  globalThis.location = {
    pathname: path.split('?')[0],
    search: path.includes('?') ? '?' + path.split('?')[1] : '',
    assign: (url) => assigned.push(url),
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const text = body === null ? '' : JSON.stringify(body);
    return new Response(status === 204 ? null : text, {
      status,
      headers: contentType ? { 'content-type': contentType } : {},
    });
  };
  return { calls, assigned };
}

test('prefixes /api/v1 and parses json', async () => {
  const { calls } = stub({ body: { ok: true } });
  assert.deepEqual(await api('/songs'), { ok: true });
  assert.equal(calls[0].url, '/api/v1/songs');
  assert.equal(calls[0].init.credentials, 'same-origin');
});

test('does not double-prefix an already prefixed path', async () => {
  const { calls } = stub();
  await api('/api/v1/health');
  assert.equal(calls[0].url, '/api/v1/health');
});

test('json option sends a json body with the right content type', async () => {
  const { calls } = stub();
  await api('/reps', { method: 'POST', json: { a: 1 } });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{"a":1}');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('FormData bodies are passed through untouched (no content type: the browser sets the boundary)', async () => {
  const { calls } = stub();
  const form = new FormData();
  form.append('title', 'x');
  await api('/songs', { method: 'POST', body: form });
  assert.equal(calls[0].init.body, form);
  assert.equal(calls[0].init.headers?.['Content-Type'], undefined);
});

test('204 resolves to null', async () => {
  stub({ status: 204, contentType: null });
  assert.equal(await api('/auth/logout', { method: 'POST' }), null);
});

test('401 redirects to sign-in carrying return_to, and never resolves', async () => {
  const { assigned } = stub({ status: 401, body: { error: 'signed_out' } }, '/practice/abc?x=1');
  let settled = false;
  api('/songs').then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(assigned, ['/signin.html?return_to=' + encodeURIComponent('/practice/abc?x=1')]);
  assert.equal(settled, false, 'a 401 leaves the page navigating away; the promise stays pending');
});

test('401 on the sign-in page itself does not redirect-loop', async () => {
  const { assigned } = stub({ status: 401, body: { error: 'signed_out' } }, '/signin.html');
  await assert.rejects(api('/auth/me'), (e) => e instanceof ApiError && e.status === 401);
  assert.deepEqual(assigned, []);
});

test('return_to is only sent for a local path', async () => {
  const { assigned } = stub({ status: 401, body: {} }, '/');
  api('/songs').catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(assigned, ['/signin.html?return_to=%2F']);
});

test('409 confirm becomes a rejected ConfirmNeeded with the count and names', async () => {
  stub({ status: 409, body: { error: 'confirm', affected: 3, names: ['a', 'b'], message: "Removing 'X' affects 3 people" } });
  await assert.rejects(
    api('/setlists/1/entries/2', { method: 'DELETE' }),
    (e) => {
      assert.ok(e instanceof ConfirmNeeded);
      assert.ok(e instanceof ApiError);
      assert.equal(e.affected, 3);
      assert.deepEqual(e.names, ['a', 'b']);
      assert.equal(e.message, "Removing 'X' affects 3 people");
      assert.equal(e.status, 409);
      return true;
    },
  );
});

test('a stale 409 is an ApiError, not a ConfirmNeeded', async () => {
  stub({ status: 409, body: { error: 'stale', version: 7 } });
  await assert.rejects(api('/setlists/1/order', { method: 'PUT', json: {} }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.ok(!(e instanceof ConfirmNeeded));
    assert.equal(e.body.version, 7);
    return true;
  });
});

test('other failures reject with status and body', async () => {
  stub({ status: 413, body: { error: 'quota', used: 5, quota: 4 } });
  await assert.rejects(api('/songs', { method: 'POST', body: new FormData() }), (e) => {
    assert.equal(e.status, 413);
    assert.equal(e.body.error, 'quota');
    return true;
  });
});

test('a non-json error body still rejects cleanly', async () => {
  stub({ status: 502, body: null, contentType: 'text/html' });
  await assert.rejects(api('/songs'), (e) => e instanceof ApiError && e.status === 502);
});

await pending;
