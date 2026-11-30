import type { Db } from '../db';
import { ValidationError } from '../domain/validate';
import { createCourse, deleteCourse, listCourses, parseCourseInput, updateCourse } from '../repo/courses';
import { exportCalendar, exportWorkspace } from '../repo/export';
import { getOverview } from '../repo/overview';
import { createRule, deleteRule, listRules, materializeAll, parseRuleInput, updateRule } from '../repo/recurrences';
import {
  createSession, deleteSession, listSessions, parseSessionInput, parseSplitInput, splitTask, updateSession,
} from '../repo/sessions';
import {
  addTaskFile, createTask, deleteTask, deleteTaskFile, getTaskDetail, listTasksWithProgress, parseTaskInput,
  updateTask, type NewTask,
} from '../repo/tasks';
import { parseUserPatch, updateUser, type User } from '../repo/users';
import { NotFoundError } from '../repo/util';

export interface ApiContext {
  db: Db;
  /** The authenticated user. Every repository call is scoped to user.id; it never comes from the request. */
  user: User;
  now: () => string;
  /** Present only when a sync source is configured for this user. */
  syncNow?: () => Promise<unknown>;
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
const tz = (c: ApiContext) => c.user.timezone;

route('GET', '/api/me', async (c) => ({ timezone: c.user.timezone, week_start: c.user.week_start, email: c.user.email, sync_configured: !!c.syncNow }));
route('PATCH', '/api/me', async (c, r) => {
  const u = await updateUser(c.db, uid(c), parseUserPatch(await body(r)), c.now());
  return { timezone: u.timezone, week_start: u.week_start, email: u.email, sync_configured: !!c.syncNow };
});

route('GET', '/api/overview', async (c) => {
  await materializeAll(c.db, c.now(), uid(c));
  return getOverview(c.db, uid(c), c.now(), tz(c));
});

route('GET', '/api/courses', (c, _r, _p, u) => listCourses(c.db, uid(c), u.searchParams.get('archived') === '1'));
route('POST', '/api/courses', async (c, r) => createCourse(c.db, uid(c), parseCourseInput(await body(r), false), c.now()));
route('PATCH', '/api/courses/:id', async (c, r, p) => updateCourse(c.db, uid(c), p.id!, parseCourseInput(await body(r), true), c.now()));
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
route('PATCH', '/api/tasks/:id', async (c, r, p) => updateTask(c.db, uid(c), p.id!, parseTaskInput(await body(r), true), c.now()));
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
route('PATCH', '/api/sessions/:id', async (c, r, p) => updateSession(c.db, uid(c), p.id!, parseSessionInput(await body(r), true), c.now()));
route('DELETE', '/api/sessions/:id', async (c, _r, p) => { await deleteSession(c.db, uid(c), p.id!); return { ok: true }; });

route('GET', '/api/recurrences', (c) => listRules(c.db, uid(c)));
route('POST', '/api/recurrences', async (c, r) => createRule(c.db, uid(c), parseRuleInput(await body(r), false), tz(c), c.now()));
route('PATCH', '/api/recurrences/:id', async (c, r, p) => updateRule(c.db, uid(c), p.id!, parseRuleInput(await body(r), true), c.now()));
route('DELETE', '/api/recurrences/:id', async (c, _r, p) => { await deleteRule(c.db, uid(c), p.id!, c.now()); return { ok: true }; });

route('GET', '/api/sync/runs', async (c) =>
  (await c.db.prepare('SELECT * FROM sync_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 20').bind(uid(c)).all()).results);
route('POST', '/api/sync/run', async (c) => {
  if (!c.syncNow) throw new ValidationError('sync', 'no sync source is configured for this account');
  return c.syncNow();
});

const attachment = (content: string, type: string, filename: string) => new Response(content, {
  headers: { 'content-type': type, 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' },
});
route('GET', '/api/export.json', async (c) => attachment(
  JSON.stringify(await exportWorkspace(c.db, uid(c), c.now()), null, 2), 'application/json; charset=utf-8',
  `academic-os-${c.now().slice(0, 10)}.json`));
route('GET', '/api/export.ics', async (c) => attachment(
  await exportCalendar(c.db, uid(c), c.now()), 'text/calendar; charset=utf-8', 'academic-os.ics'));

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
      const out = await h(ctx, req, m.groups ?? {}, url);
      return out instanceof Response ? out : json(out, req.method === 'POST' ? 201 : 200);
    } catch (e) {
      if (e instanceof ValidationError) return json({ error: e.message, field: e.field }, 400);
      if (e instanceof NotFoundError) return json({ error: e.message }, 404);
      if (e instanceof Error && /FOREIGN KEY|CHECK constraint/i.test(e.message)) return json({ error: 'invalid reference or value' }, 400);
      console.error('api error', req.method, url.pathname, e instanceof Error ? e.message : 'unknown');
      return json({ error: 'internal error' }, 500);
    }
  }
  return json({ error: methodMatched ? 'method not allowed' : 'not found' }, methodMatched ? 405 : 404);
}
