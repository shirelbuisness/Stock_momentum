// Prints a fresh VAPID key pair for Web Push. Keep the private key secret:
//   node scripts/vapid-keys.mjs
//   npx wrangler secret put VAPID_PRIVATE_KEY   (paste the private key)
//   set VAPID_PUBLIC_KEY and VAPID_SUBJECT (e.g. mailto:you@example.com) as Worker variables
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const b64u = (u) => Buffer.from(u).toString('base64url');
console.log(`VAPID_PUBLIC_KEY=${b64u(raw)}`);
console.log(`VAPID_PRIVATE_KEY=${jwk.d}`);
