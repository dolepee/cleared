// One SHA-256 spelling, shared by the purchase flow and the preview page.
//
// The chain never stores the brand name a brief asks for: it stores the SHA-256
// of it, and `buyer.mjs` computes that hash when it validates a brief. The
// preview page has to compute the same hash to match a typed brand against a
// grant or offer, so the implementation lives here and both import it. Two
// copies would eventually disagree, and a disagreement reads as "no coverage"
// on a licence the buyer already owns.
//
// WebCrypto is available in the browser and in Node, so one implementation
// serves both.

export function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(bytes) {
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}
