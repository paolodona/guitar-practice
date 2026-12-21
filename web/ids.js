// web/ids.js — client-generated ids. The hosted API takes the id of a rep and the key of a
// section from the client (docs/09 section 4.3: "id from client; duplicate id = 200 no-op",
// which is what lets a retried POST be harmless), so the browser must mint them.

/** *nBytes* random bytes as lowercase hex (2 characters each). */
export function randomHex(nBytes) {
  const bytes = new Uint8Array(nBytes);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A rep id: 128 random bits as hex (a uuid4 without the dashes; the server caps at 64 chars). */
export function newRepId() { return randomHex(16); }

/** A section key: 8 hex characters (hosted keys are 1-64 of [A-Za-z0-9_-]). */
export function newSectionKey() { return randomHex(4); }
