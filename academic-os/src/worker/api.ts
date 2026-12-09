import type { Db } from '../db';
import { ValidationError } from '../domain/validate';
import { createCourse, deleteCourse, listCourses, parseCourseInput, updateCourse } from '../repo/courses';
import { exportCalendar, exportWorkspace } from '../repo/export';
import { isLegacyOwner, claimLegacyRows, legacyStatus } from '../repo/ownership';
import { getOverview } from '../repo/overview';
import { createRule, deleteRule, listRules, materializeAll, parseRuleInput, updateRule } from '../repo/recurrences';
import {
  createSession, deleteSession, listSessions, parseSessionInput, parseSplitInput, splitTask, updateSession,
} from '../repo/sessions';
import {
  createIntegration, deleteIntegration, listIntegrations, parseIntegrationInput, updateIntegration,
} from '../repo/integrations';
import {
  addTaskFile, createTask, deleteTask, deleteTaskFile, getTaskDetail, listTasksWithProgress, parseTaskInput,
  updateTask, type NewTask,
} from '../repo/tasks';
import { parseUserPatch, updateUser, type User } from '../repo/users';
import { ConflictError, HttpError, NotFoundError, PreconditionRequiredError, requireVersion } from '../repo/util';
import {
  addPrerequisite, createTopic, deleteTopic, getTaskTopics, getTopicSummary, listRatings, listTopics, materializeReviews,
  parseRatingInput, parseTopicInput, rateTopic, removePrerequisite, setTaskTopics, studyPlan, updateTopic, weakAreas,
} from '../repo/topics';
import { autoPlan, listWindows, setWindows } from '../repo/planner';
import {
  createQuizFromNotes, deleteQuiz, getQuiz, listQuizzes, parseAnswers, parseQuizSource, submitAnswers, topicQuiz,
} from '../repo/quizzes';
import type { AiService } from '../ai/service';
import { deleteSubscription, parseSubscription, saveSubscription, sendTest, countDevices, type PushConfig } from '../repo/push';
import { applySemester, parseApply, parseSyllabusSource, previewSemester } from '../repo/semester-import';
import type { KeyRing } from '../sync/secrets';
import { syncUserIntegrations, type FeedConfig } from '../sync/integrations';

export interface ApiContext {
  db: Db;
  /** The authenticated user. Every repository call is scoped to user.id; it never comes from the request. */
  user: User;
  now: () => string;
  /** Integration secret key; null when INTEGRATION_KEY is not configured. */
  ring: KeyRing | null;
  /** Identity allowed to claim pre-multi-user rows (LEGACY_OWNER_EMAIL). */
  legacyOwnerEmail?: string;
  /** Calendar hosts this deployment trusts (ICAL_ALLOWED_HOSTS). Empty = feeds disabled. */
  icalAllowedHosts: string[];
  fetchFn?: typeof fetch;
  /** Claude (quizzes, syllabus import); null when ANTHROPIC_API_KEY is not configured. */
  ai?: AiService | null;
  /** Web Push (VAPID keys); null when not configured. */
  push?: PushConfig | null;
}

type Handler = (ctx: ApiContext, req: Request, params: Record<string, string>, url: URL) => Promise<unknown>;

const routes: [string, RegExp, Handler][] = [];
function route(method: string, pattern: string, h: Handler) {
  const re = new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`);
  routes.push([method, re, h]);
}

const body = async (req: Request) => {
  try { return await req.json(); } catch { throw new ValidationError('body', 'invalid JSON'); }
};
const uid = (c: ApiContext) => c.user.id;
const feedConfig = (c: ApiContext): FeedConfig => ({ allowedHosts: c.icalAllowedHosts, fetchFn: c.fetchFn });
const tz = (c: ApiContext) => c.user.timezone;
const me = (c: ApiContext, u: User = c.user) => ({
  timezone: u.timezone, week_start: u.week_start, daily_study_minutes: u.daily_study_minutes,
  email: u.email, version: u.version, auto_plan: u.auto_plan === 1,
  integrations_available: !!c.ring,
  ai_available: !!c.ai,
  push_public_key: c.push?.keys.publicKey ?? null,
  reminder_hour: u.reminder_hour,
  is_legacy_owner: isLegacyOwner(u.email, c.legacyOwnerEmail),
});

route('GET', '/api/me', async (c) => me(c));
route('PATCH', '/api/me', async (c, r) => {
  const b = await body(r);
  return me(c, await updateUser(c.db, uid(c), parseUserPatch(b), requireVersion(b), c.now()));
});

route('GET', '/api/overview', async (c) => {
  await materializeAll(c.db, c.now(), uid(c));
  await materializeReviews(c.db, uid(c), tz(c), c.now());
  return getOverview(c.db, uid(c), c.now(), tz(c), c.user.daily_study_minutes);
});

route('GET', '/api/courses', (c, _r, _p, u) => listCourses(c.db, uid(c), u.searchParams.get('archived') === '1'));
route('POST', '/api/courses', async (c, r) => createCourse(c.db, uid(c), parseCourseInput(await body(r), false), c.now()));
route('PATCH', '/api/courses/:id', async (c, r, p) => {
  const b = await body(r);
  return updateCourse(c.db, uid(c), p.id!, parseCourseInput(b, true), requireVersion(b), c.now());
});
route('DELETE', '/api/courses/:id', async (c, _r, p) => { await deleteCourse(c.db, uid(c), p.id!); return { ok: true }; });

route('GET', '/api/tasks', (c, _r, _p, u) => {
  const s = u.searchParams.get('status');
  return listTasksWithProgress(c.db, uid(c), {
    status: s === 'closed' || s === 'all' ? s : 'open',
    course_id: u.searchParams.get('course_id') ?? undefined,
  }, c.now());
});
route('POST', '/api/tasks', async (c, r) => createTask(c.db, uid(c), parseTaskInput(await body(r), false) as NewTask, c.now()));
route('GET', '/api/tasks/:id', (c, _r, p) => getTaskDetail(c.db, uid(c), p.id!, c.now()));
route('PATCH', '/api/tasks/:id', async (c, r, p) => {
  const b = await body(r);
  return updateTask(c.db, uid(c), p.id!, parseTaskInput(b, true), requireVersion(b), c.now());
});
route('DELETE', '/api/tasks/:id', async (c, _r, p) => { await deleteTask(c.db, uid(c), p.id!); return { ok: true }; });
route('POST', '/api/tasks/:id/sessions', async (c, r, p) => createSession(c.db, uid(c), p.id!, parseSessionInput(await body(r), false), c.now()));
route('POST', '/api/tasks/:id/split', async (c, r, p) => splitTask(c.db, uid(c), p.id!, parseSplitInput(await body(r)), tz(c), c.now()));
route('POST', '/api/tasks/:id/files', async (c, r, p) => addTaskFile(c.db, uid(c), p.id!, await body(r), c.now()));
route('DELETE', '/api/files/:id', async (c, _r, p) => { await deleteTaskFile(c.db, uid(c), p.id!); return { ok: true }; });

route('GET', '/api/sessions', (c, _r, _p, u) => {
  const from = u.searchParams.get('from');
  const to = u.searchParams.get('to');
  if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new ValidationError('from/to', 'ISO instants required');
  }
  return listSessions(c.db, uid(c), new Date(from).toISOString(), new Date(to).toISOString());
});
route('PATCH', '/api/sessions/:id', async (c, r, p) => {
  const b = await body(r);
  return updateSession(c.db, uid(c), p.id!, parseSessionInput(b, true), requireVersion(b), c.now());
});
route('DELETE', '/api/sessions/:id', async (c, _r, p) => { await deleteSession(c.db, uid(c), p.id!); return { ok: true }; });

route('GET', '/api/recurrences', (c) => listRules(c.db, uid(c)));
route('POST', '/api/recurrences', async (c, r) => createRule(c.db, uid(c), parseRuleInput(await body(r), false), tz(c), c.now()));
route('PATCH', '/api/recurrences/:id', async (c, r, p) => {
  const b = await body(r);
  return updateRule(c.db, uid(c), p.id!, parseRuleInput(b, true), requireVersion(b), c.now());
});
route('DELETE', '/api/recurrences/:id', async (c, _r, p) => { await deleteRule(c.db, uid(c), p.id!, c.now()); return { ok: true }; });

// Core 3: topics, mastery, spaced review, prerequisites.
const courseFilter = (u: URL) => ({ course_id: u.searchParams.get('course_id') ?? undefined });
route('GET', '/api/topics', (c, _r, _p, u) =>
  listTopics(c.db, uid(c), tz(c), c.now(), { ...courseFilter(u), all: u.searchParams.get('all') === '1' }));
route('POST', '/api/topics', async (c, r) => createTopic(c.db, uid(c), parseTopicInput(await body(r), false), c.now()));
route('GET', '/api/topics/weak', (c, _r, _p, u) => weakAreas(c.db, uid(c), tz(c), c.now(), courseFilter(u)));
route('GET', '/api/topics/plan', (c, _r, _p, u) => studyPlan(c.db, uid(c), tz(c), c.now(), courseFilter(u)));
route('GET', '/api/topics/:id', (c, _r, p) => getTopicSummary(c.db, uid(c), p.id!, tz(c), c.now()));
route('PATCH', '/api/topics/:id', async (c, r, p) => {
  const b = await body(r);
  return updateTopic(c.db, uid(c), p.id!, parseTopicInput(b, true), requireVersion(b), c.now());
});
route('DELETE', '/api/topics/:id', async (c, _r, p) => { await deleteTopic(c.db, uid(c), p.id!); return { ok: true }; });
route('GET', '/api/topics/:id/ratings', (c, _r, p) => listRatings(c.db, uid(c), p.id!));
route('POST', '/api/topics/:id/ratings', async (c, r, p) => rateTopic(c.db, uid(c), p.id!, parseRatingInput(await body(r)), tz(c), c.now()));
route('POST', '/api/topics/:id/prerequisites', async (c, r, p) => addPrerequisite(c.db, uid(c), p.id!, await body(r), c.now()));
route('DELETE', '/api/topics/:id/prerequisites/:requires', async (c, _r, p) => {
  await removePrerequisite(c.db, uid(c), p.id!, p.requires!);
  return { ok: true };
});
route('GET', '/api/tasks/:id/topics', (c, _r, p) => getTaskTopics(c.db, uid(c), p.id!));
route('PUT', '/api/tasks/:id/topics', async (c, r, p) => setTaskTopics(c.db, uid(c), p.id!, await body(r)));

// Core 4: study hours and the auto-planner (auto_plan itself is a field of /api/me).
route('GET', '/api/study-windows', (c) => listWindows(c.db, uid(c)));
route('PUT', '/api/study-windows', async (c, r) => setWindows(c.db, uid(c), await body(r), c.now()));
route('POST', '/api/plan/auto', async (c) => {
  await materializeAll(c.db, c.now(), uid(c));
  await materializeReviews(c.db, uid(c), tz(c), c.now());
  return autoPlan(c.db, uid(c), tz(c), c.user.daily_study_minutes, c.now());
});

route('GET', '/api/integrations', (c) => listIntegrations(c.db, uid(c)));
route('POST', '/api/integrations', async (c, r) => createIntegration(c.db, c.ring, uid(c), parseIntegrationInput(await body(r), false, c.icalAllowedHosts), c.now()));
route('PATCH', '/api/integrations/:id', async (c, r, p) => {
  const b = await body(r);
  return updateIntegration(c.db, c.ring, uid(c), p.id!, parseIntegrationInput(b, true, c.icalAllowedHosts), requireVersion(b), c.now());
});
route('DELETE', '/api/integrations/:id', async (c, _r, p) => { await deleteIntegration(c.db, uid(c), p.id!); return { ok: true }; });
route('POST', '/api/sync/run', async (c) => {
  if (!c.ring) throw new ValidationError('sync', 'integrations are not configured on this server');
  return syncUserIntegrations(c.db, c.ring, uid(c), tz(c), new Date(), feedConfig(c), { manual: true });
});
route('GET', '/api/sync/runs', async (c) =>
  (await c.db.prepare('SELECT * FROM sync_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 20').bind(uid(c)).all()).results);

// One-time claim of rows created before multi-user support. Owner only; see repo/ownership.ts.
const requireLegacyOwner = (c: ApiContext) => {
  if (!isLegacyOwner(c.user.email, c.legacyOwnerEmail)) throw new ForbiddenError();
};
route('GET', '/api/admin/legacy', async (c) => { requireLegacyOwner(c); return legacyStatus(c.db); });
route('POST', '/api/admin/legacy/claim', async (c) => { requireLegacyOwner(c); return claimLegacyRows(c.db, uid(c), c.now()); });

class ForbiddenError extends Error {}

route('GET', '/api/export.json', async (c) => new Response(
  JSON.stringify(await exportWorkspace(c.db, uid(c), c.now()), null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="academic-os-${c.now().slice(0, 10)}.json"`,
      'cache-control': 'no-store',
    },
  }));
route('GET', '/api/export.ics', async (c) => new Response(await exportCalendar(c.db, uid(c), c.now()), {
  headers: {
    'content-type': 'text/calendar; charset=utf-8',
    'content-disposition': 'attachment; filename="academic-os.ics"',
    'cache-control': 'no-store',
  },
}));

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

route('GET', '/api/quizzes', (c, _r, _p, u) => listQuizzes(c.db, uid(c), { course_id: u.searchParams.get('course_id') ?? undefined }));
route('POST', '/api/quizzes', async (c, r) =>
  createQuizFromNotes(c.db, uid(c), c.ai ?? null, parseQuizSource(await body(r)), tz(c), c.now()));
route('GET', '/api/quizzes/:id', (c, _r, p) => getQuiz(c.db, uid(c), p.id!));
route('DELETE', '/api/quizzes/:id', async (c, _r, p) => { await deleteQuiz(c.db, uid(c), p.id!); return { ok: true }; });
route('POST', '/api/quiz-answers', async (c, r) => submitAnswers(c.db, uid(c), parseAnswers(await body(r)), tz(c), c.now()));
route('POST', '/api/import/syllabus', async (c, r) =>
  previewSemester(c.db, uid(c), c.ai ?? null, parseSyllabusSource(await body(r)), tz(c), c.now()));
route('POST', '/api/import/apply', async (c, r) => applySemester(c.db, uid(c), parseApply(await body(r)), tz(c), c.now()));
route('GET', '/api/push/devices', async (c) => ({ devices: await countDevices(c.db, uid(c)) }));
route('POST', '/api/push/subscriptions', async (c, r) => {
  if (!c.push) throw new HttpError(503, 'push_not_configured', 'Phone reminders need VAPID keys on the server.');
  return saveSubscription(c.db, uid(c), parseSubscription(await body(r)), c.now());
});
route('POST', '/api/push/unsubscribe', async (c, r) => deleteSubscription(c.db, uid(c), await body(r)));
route('POST', '/api/push/test', async (c) => sendTest(c.db, uid(c), c.push ?? null, c.now()));
route('GET', '/api/topics/:id/quiz', (c, _r, p) => topicQuiz(c.db, uid(c), p.id!));

export async function handleApi(ctx: ApiContext, req: Request): Promise<Response> {
  const url = new URL(req.url);
  let methodMatched = false;
  for (const [method, re, h] of routes) {
    const m = re.exec(url.pathname);
    if (!m) continue;
    methodMatched = true;
    if (method !== req.method) continue;
    try {
      const out = await h(ctx, req, m.groups ?? {}, url);
      if (out instanceof Response) return out;
      const created = req.method === 'POST' && !/\/(sync\/run|claim|plan\/auto|quiz-answers|import\/syllabus|push\/unsubscribe|push\/test)$/.test(url.pathname);
      return json(out, created ? 201 : 200);
    } catch (e) {
      if (e instanceof ValidationError) return json({ error: e.message, field: e.field }, 400);
      if (e instanceof NotFoundError) return json({ error: e.message }, 404);
      if (e instanceof PreconditionRequiredError) return json({ error: e.message }, 428);
      if (e instanceof ForbiddenError) return json({ error: 'forbidden' }, 403);
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      if (e instanceof ConflictError) {
        // The client keeps its unsaved input and gets the latest version to reconcile.
        return json({ error: 'stale_version', current: e.current }, 409);
      }
      if (e instanceof Error && /FOREIGN KEY|CHECK constraint/i.test(e.message)) return json({ error: 'invalid reference or value' }, 400);
      console.error('api error', req.method, url.pathname, e instanceof Error ? e.message : 'unknown');
      return json({ error: 'internal error' }, 500);
    }
  }
  return json({ error: methodMatched ? 'method not allowed' : 'not found' }, methodMatched ? 405 : 404);
}
