import { DEFAULT_TZ } from '../domain/time';
import { materializeAll } from '../repo/recurrences';
import { resolveUser, type Identity, type User } from '../repo/users';
import { runSync } from '../sync/merge';
import { MoodleIcalAdapter } from '../sync/moodle-ical';
import { handleApi } from './api';
import { verifyAccessJwt } from './auth';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Default timezone for newly created users (each user can change theirs). */
  TIMEZONE?: string;
  /** Cloudflare Access: https://<team>.cloudflareaccess.com and the application AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Required. Comma-separated e-mails allowed, checked in addition to the Access policy (defence in depth). */
  ALLOWED_EMAILS?: string;
  /** Local development only (.dev.vars). Never set in production. */
  DEV_NO_AUTH?: string;
  /**
   * Interim single-account sync configuration (secret). It is bound to exactly one user,
   * MOODLE_OWNER_EMAIL; other users never see or trigger it. Per-user integration
   * credentials need encrypted per-user storage first (see README, "Multi-user").
   */
  MOODLE_ICAL_URL?: string;
  MOODLE_OWNER_EMAIL?: string;
  MOODLE_SOURCE?: string;
}

const DEV_IDENTITY: Identity = { subject: 'dev:local', email: 'dev@localhost' };

function moodleAdapter(env: Env, user: Pick<User, 'email' | 'timezone'>) {
  if (!env.MOODLE_ICAL_URL || !env.MOODLE_OWNER_EMAIL || !env.MOODLE_SOURCE) return null;
  if (user.email?.toLowerCase() !== env.MOODLE_OWNER_EMAIL.trim().toLowerCase()) return null;
  return new MoodleIcalAdapter(env.MOODLE_SOURCE, env.MOODLE_ICAL_URL, user.timezone);
}

/** Returns the verified identity, or a Response refusing the request. */
async function authenticate(req: Request, env: Env): Promise<Identity | Response> {
  if (env.DEV_NO_AUTH === '1') {
    const host = new URL(req.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return DEV_IDENTITY;
    return new Response('DEV_NO_AUTH is only honoured on localhost', { status: 403 });
  }
  const allowedEmails = env.ALLOWED_EMAILS?.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  // Fail closed: without an explicit allow-list, a too-broad Access policy (e.g. "any
  // e-mail with a one-time PIN") would expose the service to anyone who can receive e-mail.
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !allowedEmails.length) {
    return new Response('server not configured: ACCESS_TEAM_DOMAIN / ACCESS_AUD / ALLOWED_EMAILS missing', { status: 503 });
  }
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return new Response('unauthorized', { status: 401 });
  try {
    const id = await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, allowedEmails });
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
    const adapter = moodleAdapter(env, user);
    return handleApi({
      db: env.DB, user, now,
      syncNow: adapter ? () => runSync(env.DB, user.id, adapter) : undefined,
    }, req);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      await materializeAll(env.DB, new Date().toISOString());
      if (!env.MOODLE_OWNER_EMAIL) return;
      const owner = await env.DB.prepare('SELECT * FROM users WHERE lower(email) = ?')
        .bind(env.MOODLE_OWNER_EMAIL.trim().toLowerCase()).first<User>();
      const adapter = owner ? moodleAdapter(env, owner) : null;
      if (owner && adapter) await runSync(env.DB, owner.id, adapter);
    })());
  },
} satisfies ExportedHandler<Env>;
