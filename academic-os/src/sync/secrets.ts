/**
 * Authenticated encryption for per-user integration secrets (AES-256-GCM via WebCrypto,
 * no dependency). The key comes from the INTEGRATION_KEY Worker secret (base64, 32
 * bytes). Each value is bound to its context (`aad`: owner and row) so a ciphertext
 * copied to another user or row fails to decrypt.
 */

export interface KeyRing {
  /** Stored with each sealed value so keys can be rotated later. */
  kid: string;
  key: CryptoKey;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function toB64(b: Uint8Array): string {
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin);
}

/** Returns null when no key is configured: integrations then refuse to store secrets. */
export async function loadKeyRing(b64: string | undefined): Promise<KeyRing | null> {
  if (!b64) return null;
  let raw: Uint8Array;
  try { raw = fromB64(b64.trim()); } catch { throw new Error('INTEGRATION_KEY is not valid base64'); }
  if (raw.length !== 32) throw new Error('INTEGRATION_KEY must decode to 32 bytes');
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { kid: 'v1', key };
}

export async function seal(ring: KeyRing, plaintext: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, ring.key, enc.encode(plaintext)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return toB64(out);
}

/** Throws a generic error on any failure (wrong key, wrong context, tampering). */
export async function open(ring: KeyRing, sealed: string, aad: string): Promise<string> {
  try {
    const b = fromB64(sealed);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b.slice(0, 12), additionalData: enc.encode(aad) }, ring.key, b.slice(12));
    return dec.decode(pt);
  } catch {
    throw new Error('stored secret cannot be opened; reconnect the integration');
  }
}
