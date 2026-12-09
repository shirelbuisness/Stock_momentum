import { DEFAULT_TZ } from '../domain/time';
import { materializeAll } from '../repo/recurrences';
import { materializeReviews } from '../repo/topics';
import { autoPlan, getSettings } from '../repo/planner';
import { runSync } from '../sync/merge';
import { MoodleIcalAdapter } from '../sync/moodle-ical';
import { handleApi, type ApiContext } from './api';
import { verifyAccessJwt } from './auth';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  TIMEZONE?: string;
  /** Cloudflare Access: https://<team>.cloudflareaccess.com and the application AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Required. Comma-separated e-mails allowed, checked in addition to the Access policy (defence in depth). */
  ALLOWED_EMAILS?: string;
  /** Local development only (.dev.vars). Never set in production. */
  DEV_NO_AUTH?: string;
  /** Secret (wrangler secret put). Moodle calendar export URL; enables background sync. */
  MOODLE_ICAL_URL?: string;
  MOODLE_SOURCE?: string;
}

function context(env: Env): ApiContext {
  const tz = env.TIMEZONE || DEFAULT_TZ;
  const adapter = moodleAdapter(env, tz);
  return {
    db: env.DB,
    tz,
    now: () => new Date().toISOString(),
    syncNow: adapter ? () => runSync(env.DB, adapter) : undefined,
  };
}

function moodleAdapter(env: Env, tz: string) {
  if (!env.MOODLE_ICAL_URL) return null;
  return new MoodleIcalAdapter(env.MOODLE_SOURCE || 'moodle:tau:2026', env.MOODLE_ICAL_URL, tz);
}

async function authorize(req: Request, env: Env): Promise<Response | null> {
  if (env.DEV_NO_AUTH === '1') {
    const host = new URL(req.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return null;
    return new Response('DEV_NO_AUTH is only honoured on localhost', { status: 403 });
  }
  const allowedEmails = env.ALLOWED_EMAILS?.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
  // Fail closed: without an explicit allow-list, a too-broad Access policy (e.g. "any
  // e-mail with a one-time PIN") would expose all data to anyone who can receive e-mail.
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !allowedEmails.length) {
    return new Response('server not configured: ACCESS_TEAM_DOMAIN / ACCESS_AUD / ALLOWED_EMAILS missing', { status: 503 });
  }
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return new Response('unauthorized', { status: 401 });
  try {
    await verifyAccessJwt(token, {
      teamDomain: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
      allowedEmails,
    });
    return null;
  } catch {
    return new Response('forbidden', { status: 403 });
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const denied = await authorize(req, env);
    if (denied) return denied;
    // State-changing requests must be JSON: blocks cross-site form posts (CSRF) because
    // a JSON content type forces a CORS preflight, which this API never approves.
    if (req.method !== 'GET' && req.method !== 'DELETE' && !req.headers.get('content-type')?.startsWith('application/json')) {
      return new Response('expected application/json', { status: 415 });
    }
    return handleApi(context(env), req);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const tz = env.TIMEZONE || DEFAULT_TZ;
    ctx.waitUntil((async () => {
      await materializeAll(env.DB, new Date().toISOString());
      await materializeReviews(env.DB, tz, new Date().toISOString());
      const adapter = moodleAdapter(env, tz);
      if (adapter) await runSync(env.DB, adapter);
      // After sync, so new Moodle deadlines get planned in the same run.
      if ((await getSettings(env.DB)).auto_plan) await autoPlan(env.DB, tz, new Date().toISOString());
    })());
  },
} satisfies ExportedHandler<Env>;
