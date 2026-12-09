// Web Push from a Worker with WebCrypto only: payload encryption (RFC 8291, aes128gcm per
// RFC 8188) and VAPID authentication (RFC 8292). No Node libraries, so it runs in workerd.

const enc = new TextEncoder();

export const b64u = {
  encode(b: ArrayBuffer | Uint8Array): string {
    const u = b instanceof Uint8Array ? b : new Uint8Array(b);
    let s = '';
    for (const x of u) s += String.fromCharCode(x);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(s: string): Uint8Array {
    const t = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  },
};

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/** A P-256 key pair from its raw public point (65 bytes) and private scalar (32 bytes). */
async function importPrivate(publicRaw: Uint8Array, d: Uint8Array, alg: 'ECDH' | 'ECDSA'): Promise<CryptoKey> {
  const jwk = { kty: 'EC', crv: 'P-256', d: b64u.encode(d), x: b64u.encode(publicRaw.slice(1, 33)), y: b64u.encode(publicRaw.slice(33, 65)), ext: true };
  return crypto.subtle.importKey('jwk', jwk, { name: alg, namedCurve: 'P-256' }, false, alg === 'ECDH' ? ['deriveBits'] : ['sign']);
}

export interface PushSubscriptionKeys { endpoint: string; p256dh: string; auth: string }

/**
 * Encrypts `plaintext` for one subscription (RFC 8291). `fixed` is for the RFC's test vector
 * only: normally the salt and the sender key pair are fresh for every message.
 */
export async function encryptPayload(
  sub: { p256dh: string; auth: string }, plaintext: Uint8Array,
  fixed?: { salt: Uint8Array; asPublic: Uint8Array; asPrivate: Uint8Array },
): Promise<Uint8Array> {
  const uaPublic = b64u.decode(sub.p256dh);
  const authSecret = b64u.decode(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('bad subscription keys');
  let asPublic: Uint8Array;
  let asPrivateKey: CryptoKey;
  if (fixed) {
    asPublic = fixed.asPublic;
    asPrivateKey = await importPrivate(fixed.asPublic, fixed.asPrivate, 'ECDH');
  } else {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
    asPrivateKey = kp.privateKey;
  }
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  // Standard WebCrypto spells it `public`; the Workers type file calls it `$public`.
  const ecdh = { name: 'ECDH', public: uaKey } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdh, asPrivateKey, 256));

  const prkKey = await hmac(authSecret, ecdhSecret);
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1]));
  const ikm = await hmac(prkKey, keyInfo);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, enc.encode('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
  const nonce = (await hmac(prk, enc.encode('Content-Encoding: nonce\0\x01'))).slice(0, 12);

  const record = concat(plaintext, new Uint8Array([2])); // single, last record; no padding
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, record));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, ct);
}

export interface VapidKeys { publicKey: string; privateKey: string; subject: string }

/** `Authorization: vapid t=…, k=…` for one push service origin, valid 12 hours. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, nowMs: number): Promise<string> {
  const pub = b64u.decode(keys.publicKey);
  const signer = await importPrivate(pub, b64u.decode(keys.privateKey), 'ECDSA');
  const head = b64u.encode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u.encode(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: keys.subject,
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u.encode(sig)}, k=${keys.publicKey}`;
}

/**
 * Push services the Worker may call. Subscriptions come from the browser, so this list is what
 * stops a forged "subscription" from making the Worker fetch an arbitrary URL.
 */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
export function isPushEndpoint(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  return PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

export type SendOutcome = 'ok' | 'gone' | 'failed';

/** Sends one notification. 'gone' means the subscription no longer exists and should be deleted. */
export async function sendPush(
  sub: PushSubscriptionKeys, payload: object, keys: VapidKeys, nowMs: number, fetchFn: typeof fetch = fetch,
): Promise<SendOutcome> {
  if (!isPushEndpoint(sub.endpoint)) return 'gone';
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(payload)));
  try {
    const r = await fetchFn(sub.endpoint, {
      method: 'POST',
      headers: {
        authorization: await vapidAuthorization(sub.endpoint, keys, nowMs),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(12 * 3600),
        urgency: 'normal',
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status === 404 || r.status === 410) return 'gone';
    return r.ok ? 'ok' : 'failed';
  } catch {
    return 'failed';
  }
}
