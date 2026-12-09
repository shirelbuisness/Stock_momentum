/**
 * Cloudflare Access JWT verification. Access sits in front of the whole hostname and
 * handles login (Google / one-time e-mail PIN); the Worker additionally verifies the
 * signed assertion so that a request reaching the Worker by any other route (e.g. the
 * workers.dev URL) is rejected. Disable the workers.dev route in production as well.
 */

interface Jwk extends JsonWebKey { kid: string }

const keyCache = new Map<string, { keys: Map<string, CryptoKey>; fetchedAt: number }>();
const KEY_TTL_MS = 60 * 60 * 1000;
/** Forced refetches (unknown key id) are rate-limited: an attacker must not be able to make every request an outbound fetch. */
const FORCED_REFETCH_MIN_MS = 60 * 1000;
const lastForcedAt = new Map<string, number>();
/** Tokens are small; anything larger is rejected before any parsing or key lookup. */
export const MAX_TOKEN_LENGTH = 8192;

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function getKeys(teamDomain: string, fetchFn: typeof fetch, force = false): Promise<Map<string, CryptoKey>> {
  const cached = keyCache.get(teamDomain);
  if (cached && !force && Date.now() - cached.fetchedAt < KEY_TTL_MS) return cached.keys;
  const res = await fetchFn(`${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`access certs: HTTP ${res.status}`);
  const body = (await res.json()) as { keys: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const k of body.keys) {
    keys.set(k.kid, await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  keyCache.set(teamDomain, { keys, fetchedAt: Date.now() });
  return keys;
}

export interface AccessIdentity { email: string | null; sub: string }

export async function verifyAccessJwt(
  token: string, opts: { teamDomain: string; audience: string; allowedEmails?: string[]; now?: number; fetchFn?: typeof fetch },
): Promise<AccessIdentity> {
  const fetchFn = opts.fetchFn ?? fetch;
  if (token.length > MAX_TOKEN_LENGTH) throw new Error('token too large');
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('malformed token');
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h))) as { alg: string; kid: string };
  if (header.alg !== 'RS256') throw new Error('unexpected alg');
  let keys = await getKeys(opts.teamDomain, fetchFn);
  if (!keys.has(header.kid)) {
    // Key rotation: refetch once, but at most once per minute per team.
    const last = lastForcedAt.get(opts.teamDomain) ?? 0;
    if (Date.now() - last >= FORCED_REFETCH_MIN_MS) {
      lastForcedAt.set(opts.teamDomain, Date.now());
      keys = await getKeys(opts.teamDomain, fetchFn, true);
    }
  }
  const key = keys.get(header.kid);
  if (!key) throw new Error('unknown key');
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('bad signature');
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p))) as {
    aud: string | string[]; exp: number; nbf?: number; iss: string; email?: string; sub: string;
  };
  const now = (opts.now ?? Date.now()) / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(opts.audience)) throw new Error('wrong audience');
  if (claims.iss !== opts.teamDomain) throw new Error('wrong issuer');
  if (claims.exp < now - 30) throw new Error('expired');
  if (claims.nbf && claims.nbf > now + 30) throw new Error('not yet valid');
  const email = claims.email?.toLowerCase() ?? null;
  if (opts.allowedEmails?.length && (!email || !opts.allowedEmails.includes(email))) throw new Error('email not allowed');
  return { email, sub: claims.sub };
}
