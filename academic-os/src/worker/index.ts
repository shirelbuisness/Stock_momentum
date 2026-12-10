import { DEFAULT_TZ } from '../domain/time';
import { materializeAll } from '../repo/recurrences';
import { autoPlanAll } from '../repo/planner';
import { materializeReviewsAll } from '../repo/topics';
import { resolveUser, type Identity } from '../repo/users';
import { loadKeyRing, type KeyRing } from '../sync/secrets';
import { syncDueIntegrations } from '../sync/integrations';
import { syncDueMoodleAccounts, type FileStore, type MoodleConfig } from '../moodle/sync';
import { parseAllowedHosts } from '../sync/url-policy';
import { handleApi } from './api';
import { sendDueReminders, type PushConfig } from '../repo/push';
import { verifyAccessJwt } from './auth';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Default timezone for newly created users (each user can change theirs). */
  TIMEZONE?: string;
  /** Cloudflare Access: https://<team>.cloudflareaccess.com and the application AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Required. Comma-separated e-mails allowed, checked in addition to the Access policy. */
  ALLOWED_EMAILS?: string;
  /** Local development only (.dev.vars). Honoured on localhost only. */
  DEV_NO_AUTH?: string;
  /** Secret. Base64 of 32 random bytes; seals per-user integration URLs (AES-GCM). */
  INTEGRATION_KEY?: string;
  /** Optional. The one identity allowed to claim pre-multi-user rows (once). */
  LEGACY_OWNER_EMAIL?: string;
  /** Comma-separated exact calendar host names users may connect. Unset = no feeds (fail closed). */
  ICAL_ALLOWED_HOSTS?: string;
  /** Web Push (VAPID). Generate with `node scripts/vapid-keys.mjs`. All three set = reminders on. */
  VAPID_PUBLIC_KEY?: string;
  /** Secret. */
  VAPID_PRIVATE_KEY?: string;
  /** Contact for push services, e.g. "mailto:you@example.com". */
  VAPID_SUBJECT?: string;
  /** Moodle sign-in: exact hosts of the Moodle site and its login (identity provider), comma-separated. Unset = off. */
  MOODLE_ALLOWED_HOSTS?: string;
  /** Optional: the Moodle site pre-filled in Settings, e.g. https://moodle.example.edu/2026/ */
  MOODLE_DEFAULT_SITE?: string;
  /** R2 bucket for course files (in-app downloads). Optional. */
  FILES?: R2Bucket;
  /** Google Drive (optional): OAuth client of a Google Cloud project with the Drive API on. */
  GOOGLE_CLIENT_ID?: string;
  /** Secret. */
  GOOGLE_CLIENT_SECRET?: string;
}

function moodleConfig(env: Env): MoodleConfig | null {
  const allowedHosts = parseAllowedHosts(env.MOODLE_ALLOWED_HOSTS);
  if (!allowedHosts.length) return null;
  return {
    allowedHosts,
    files: (env.FILES as unknown as FileStore | undefined) ?? null,
    google: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } : null,
    defaultSite: env.MOODLE_DEFAULT_SITE ?? null,
  };
}

function pushConfig(env: Env): PushConfig | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return null;
  return { keys: { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT } };
}

const DEV_IDENTITY: Identity = { subject: 'dev:local', email: 'dev@localhost' };

/**
 * Returns the verified identity, or a Response refusing the request. Fails closed:
 * a missing, malformed, unverifiable, or not-allowed token never reaches the data layer.
 */
export async function authenticate(req: Request, env: Env, fetchFn: typeof fetch = fetch): Promise<Identity | Response> {
  if (env.DEV_NO_AUTH === '1') {
    const host = new URL(req.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return DEV_IDENTITY;
    return new Response('DEV_NO_AUTH is only honoured on localhost', { status: 403 });
  }
  const allowedEmails = env.ALLOWED_EMAILS?.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !allowedEmails.length) {
    return new Response('server not configured: ACCESS_TEAM_DOMAIN / ACCESS_AUD / ALLOWED_EMAILS missing', { status: 503 });
  }
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return new Response('unauthorized', { status: 401 });
  try {
    const id = await verifyAccessJwt(token, {
      teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, allowedEmails, fetchFn,
    });
    // Namespaced by issuer so a future second identity provider cannot collide.
    return { subject: `access:${id.sub}`, email: id.email };
  } catch {
    return new Response('forbidden', { status: 403 });
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const identity = await authenticate(req, env);
    if (identity instanceof Response) return identity;
    // State-changing requests must be JSON: blocks cross-site form posts (CSRF) because
    // a JSON content type forces a CORS preflight, which this API never approves.
    if (req.method !== 'GET' && req.method !== 'DELETE' && !req.headers.get('content-type')?.startsWith('application/json')) {
      return new Response('expected application/json', { status: 415 });
    }
    const now = () => new Date().toISOString();
    const user = await resolveUser(env.DB, identity, env.TIMEZONE || DEFAULT_TZ, now());
    let ring: KeyRing | null;
    try {
      ring = await loadKeyRing(env.INTEGRATION_KEY);
    } catch {
      return new Response('server misconfigured: INTEGRATION_KEY is invalid', { status: 503 });
    }
    return handleApi({
      db: env.DB, user, now, ring, legacyOwnerEmail: env.LEGACY_OWNER_EMAIL,
      icalAllowedHosts: parseAllowedHosts(env.ICAL_ALLOWED_HOSTS),
      push: pushConfig(env),
      moodle: moodleConfig(env),
    }, req);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      const now = new Date();
      // Hourly trigger: reminders every hour (each user's own hour); the rest every 6 hours.
      const push = pushConfig(env);
      if (push) await sendDueReminders(env.DB, push, now.toISOString()).catch((e) => console.error('reminders', e instanceof Error ? e.message : e));
      // Moodle every 3 hours: files arrive in batches, so a big first import catches up within a day.
      const ring = await loadKeyRing(env.INTEGRATION_KEY).catch(() => null);
      const moodle = moodleConfig(env);
      if (ring && moodle && now.getUTCHours() % 3 === 0) {
        await syncDueMoodleAccounts(env.DB, ring, now, moodle).catch((e) => console.error('moodle', e instanceof Error ? e.message : e));
      }
      if (now.getUTCHours() % 6 !== 0) return;
      await materializeAll(env.DB, now.toISOString());
      if (ring) await syncDueIntegrations(env.DB, ring, now, { allowedHosts: parseAllowedHosts(env.ICAL_ALLOWED_HOSTS) });
      // After sync, so new deadlines get reviews and sessions in the same run.
      await materializeReviewsAll(env.DB, now.toISOString());
      await autoPlanAll(env.DB, now.toISOString());
    })());
  },
} satisfies ExportedHandler<Env>;
