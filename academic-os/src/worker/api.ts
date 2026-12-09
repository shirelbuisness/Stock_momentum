import type { Db } from '../db';
import { ValidationError } from '../domain/validate';
import { createCourse, deleteCourse, listCourses, parseCourseInput, updateCourse } from '../repo/courses';
import { getOverview } from '../repo/overview';
import { createRule, deleteRule, listRules, materializeAll, parseRuleInput, updateRule } from '../repo/recurrences';
import {
  createSession, deleteSession, listSessions, parseSessionInput, parseSplitInput, splitTask, updateSession,
} from '../repo/sessions';
import {
  addTaskFile, createTask, deleteTask, deleteTaskFile, getTaskDetail, listTasksWithProgress, parseTaskInput,
  updateTask, type NewTask,
} from '../repo/tasks';
import {
  addPrerequisite, createTopic, deleteTopic, getTaskTopics, getTopicSummary, listRatings, listTopics, materializeReviews,
  parseRatingInput, parseTopicInput, rateTopic, removePrerequisite, setTaskTopics, studyPlan, updateTopic, weakAreas,
} from '../repo/topics';
import { autoPlan, getSettings, listWindows, setWindows, updateSettings } from '../repo/planner';
import { NotFoundError } from '../repo/util';

export interface ApiContext {
  db: Db;
  tz: string;
  now: () => string;
  /** Present only when a sync source is configured. */
  syncNow?: () => Promise<unknown>;
}

type Handler = (ctx: ApiContext, req: Request, params: Record<string, string>, url: URL) => Promise<unknown>;

const routes: [string, RegExp, Handler][] = [];
function route(method: string, pattern: string, h: Handler) {
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`);
  routes.push([method, re, h]);
}

const body = async (req: Request) => {
  try { return await req.json(); } catch { throw new ValidationError('body', 'invalid JSON'); }
};

route('GET', '/api/overview', async (c) => {
  await materializeAll(c.db, c.now());
  await materializeReviews(c.db, c.tz, c.now());
  return getOverview(c.db, c.now(), c.tz);
});

route('GET', '/api/courses', (c, _r, _p, u) => listCourses(c.db, u.searchParams.get('archived') === '1'));
route('POST', '/api/courses', async (c, r) => createCourse(c.db, parseCourseInput(await body(r), false), c.now()));
route('PATCH', '/api/courses/:id', async (c, r, p) => updateCourse(c.db, p.id!, parseCourseInput(await body(r), true), c.now()));
route('DELETE', '/api/courses/:id', async (c, _r, p) => { await deleteCourse(c.db, p.id!); return { ok: true }; });

route('GET', '/api/tasks', (c, _r, _p, u) => {
  const s = u.searchParams.get('status');
  return listTasksWithProgress(c.db, {
    status: s === 'closed' || s === 'all' ? s : 'open',
    course_id: u.searchParams.get('course_id') ?? undefined,
  }, c.now());
});
route('POST', '/api/tasks', async (c, r) => createTask(c.db, parseTaskInput(await body(r), false) as NewTask, c.now()));
route('GET', '/api/tasks/:id', (c, _r, p) => getTaskDetail(c.db, p.id!, c.now()));
route('PATCH', '/api/tasks/:id', async (c, r, p) => updateTask(c.db, p.id!, parseTaskInput(await body(r), true), c.now()));
route('DELETE', '/api/tasks/:id', async (c, _r, p) => { await deleteTask(c.db, p.id!); return { ok: true }; });
route('POST', '/api/tasks/:id/sessions', async (c, r, p) => createSession(c.db, p.id!, parseSessionInput(await body(r), false), c.now()));
route('POST', '/api/tasks/:id/split', async (c, r, p) => splitTask(c.db, p.id!, parseSplitInput(await body(r)), c.tz, c.now()));
route('POST', '/api/tasks/:id/files', async (c, r, p) => addTaskFile(c.db, p.id!, await body(r), c.now()));
route('DELETE', '/api/files/:id', async (c, _r, p) => { await deleteTaskFile(c.db, p.id!); return { ok: true }; });

route('GET', '/api/sessions', (c, _r, _p, u) => {
  const from = u.searchParams.get('from');
  const to = u.searchParams.get('to');
  if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new ValidationError('from/to', 'ISO instants required');
  }
  return listSessions(c.db, new Date(from).toISOString(), new Date(to).toISOString());
});
route('PATCH', '/api/sessions/:id', async (c, r, p) => updateSession(c.db, p.id!, parseSessionInput(await body(r), true), c.now()));
route('DELETE', '/api/sessions/:id', async (c, _r, p) => { await deleteSession(c.db, p.id!); return { ok: true }; });

route('GET', '/api/recurrences', (c) => listRules(c.db));
route('POST', '/api/recurrences', async (c, r) => createRule(c.db, parseRuleInput(await body(r), false), c.tz, c.now()));
route('PATCH', '/api/recurrences/:id', async (c, r, p) => updateRule(c.db, p.id!, parseRuleInput(await body(r), true), c.now()));
route('DELETE', '/api/recurrences/:id', async (c, _r, p) => { await deleteRule(c.db, p.id!, c.now()); return { ok: true }; });

const courseFilter = (u: URL) => ({ course_id: u.searchParams.get('course_id') ?? undefined });
route('GET', '/api/topics', (c, _r, _p, u) =>
  listTopics(c.db, c.tz, c.now(), { ...courseFilter(u), all: u.searchParams.get('all') === '1' }));
route('POST', '/api/topics', async (c, r) => createTopic(c.db, parseTopicInput(await body(r), false), c.now()));
route('GET', '/api/topics/weak', (c, _r, _p, u) => weakAreas(c.db, c.tz, c.now(), courseFilter(u)));
route('GET', '/api/topics/plan', (c, _r, _p, u) => studyPlan(c.db, c.tz, c.now(), courseFilter(u)));
route('GET', '/api/topics/:id', (c, _r, p) => getTopicSummary(c.db, p.id!, c.tz, c.now()));
route('PATCH', '/api/topics/:id', async (c, r, p) => updateTopic(c.db, p.id!, parseTopicInput(await body(r), true), c.now()));
route('DELETE', '/api/topics/:id', async (c, _r, p) => { await deleteTopic(c.db, p.id!); return { ok: true }; });
route('GET', '/api/topics/:id/ratings', (c, _r, p) => listRatings(c.db, p.id!));
route('POST', '/api/topics/:id/ratings', async (c, r, p) => rateTopic(c.db, p.id!, parseRatingInput(await body(r)), c.tz, c.now()));
route('POST', '/api/topics/:id/prerequisites', async (c, r, p) => addPrerequisite(c.db, p.id!, await body(r), c.now()));
route('DELETE', '/api/topics/:id/prerequisites/:requires', async (c, _r, p) => {
  await removePrerequisite(c.db, p.id!, p.requires!);
  return { ok: true };
});
route('GET', '/api/tasks/:id/topics', (c, _r, p) => getTaskTopics(c.db, p.id!));
route('PUT', '/api/tasks/:id/topics', async (c, r, p) => setTaskTopics(c.db, p.id!, await body(r)));

route('GET', '/api/study-windows', (c) => listWindows(c.db));
route('PUT', '/api/study-windows', async (c, r) => setWindows(c.db, await body(r), c.now()));
route('GET', '/api/settings', (c) => getSettings(c.db));
route('PATCH', '/api/settings', async (c, r) => updateSettings(c.db, await body(r)));
route('POST', '/api/plan/auto', async (c) => {
  await materializeAll(c.db, c.now());
  await materializeReviews(c.db, c.tz, c.now());
  return autoPlan(c.db, c.tz, c.now());
});

route('GET', '/api/sync/runs', async (c) =>
  (await c.db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 20').all()).results);
route('POST', '/api/sync/run', async (c) => {
  if (!c.syncNow) throw new ValidationError('sync', 'no sync source is configured');
  return c.syncNow();
});

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export async function handleApi(ctx: ApiContext, req: Request): Promise<Response> {
  const url = new URL(req.url);
  let methodMatched = false;
  for (const [method, re, h] of routes) {
    const m = re.exec(url.pathname);
    if (!m) continue;
    methodMatched = true;
    if (method !== req.method) continue;
    try {
      return json(await h(ctx, req, m.groups ?? {}, url), req.method === 'POST' ? 201 : 200);
    } catch (e) {
      if (e instanceof ValidationError) return json({ error: e.message, field: e.field }, 400);
      if (e instanceof NotFoundError) return json({ error: e.message }, 404);
      if (e instanceof Error && /FOREIGN KEY|CHECK constraint/i.test(e.message)) return json({ error: 'invalid reference or value' }, 400);
      console.error('api error', req.method, url.pathname, e);
      return json({ error: 'internal error' }, 500);
    }
  }
  return json({ error: methodMatched ? 'method not allowed' : 'not found' }, methodMatched ? 405 : 404);
}
