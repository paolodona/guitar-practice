// web/tests/render_stub.mjs — shared test helper (not a test: the lint glob only runs
// test_*.mjs). docs/09 task 2.9: the hosted render endpoint no longer returns audio. A
// hit is `200 {key, url}` and the bytes live at that immutable URL, so every engine test
// that used to stub "the render endpoint answered 200 with bytes" now needs the second
// hop too.
//
// `twoStepRender(inner)` wraps a fetch stub written the OLD way (200 = a hit) so it
// answers the way the server does: the 200 grows a JSON body naming a file URL, and a
// fetch of that file URL returns the bytes. The decoded buffer's `tag` stays the URL of
// the RENDER request that produced it, so existing assertions that identify a buffer by
// its render URL keep working. Statuses other than 200 pass straight through (202 and
// 422 and 500 are the endpoint's own answers, not the file's), and the wrapper keeps the
// inner stub's helpers (`seen`, `release`, `inFlight`, `countFor`) so tests that gate on
// them are unchanged. `seen` therefore lists RENDER requests only; `files` lists the
// second hop, which is what the two-step tests assert on.

export const RENDER_FILE_PREFIX = '/api/v1/renders/';

export function twoStepRender(inner) {
  const fileToRender = new Map();
  const files = [];
  const fn = async (u, init) => {
    if (typeof u === 'string' && u.startsWith(RENDER_FILE_PREFIX)) {
      files.push(u);
      return {
        ok: true,
        status: 200,
        statusText: '200',
        async json() { throw new Error('a render file is bytes, not JSON'); },
        async arrayBuffer() { return { tag: fileToRender.get(u) ?? u }; },
      };
    }
    const res = await inner(u, init);
    if (res.status !== 200) return res;
    const fileUrl = `${RENDER_FILE_PREFIX}${fileToRender.size}.flac`;
    fileToRender.set(fileUrl, u);
    return {
      ...res,
      async json() { return { key: `key${fileToRender.size}`, url: fileUrl }; },
    };
  };
  Object.assign(fn, inner);
  fn.files = files;
  return fn;
}
