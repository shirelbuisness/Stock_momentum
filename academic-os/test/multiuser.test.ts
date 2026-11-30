import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { applySnapshot } from '../src/sync/merge';
import { resolveUser, type User } from '../src/repo/users';
import { applyMigration, createTestDb, migrationFiles } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z';
type TestDb = ReturnType<typeof createTestDb>;

async function asUser(db: TestDb, user: User) {
  const ctx: ApiContext = { db, user, now: () => NOW, ring: null, icalAllowedHosts: [] };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await r.text();
    return { status: r.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
  };
}

describe('workspace isolation (server-side)', () => {
  let db: TestDb;
  let a: Awaited<ReturnType<typeof asUser>>;
  let b: Awaited<ReturnType<typeof asUser>>;
  let alice: User;
  let bob: User;
  beforeEach(async () => {
    db = createTestDb();
    alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@uni-a.example' }, 'Europe/Berlin', NOW);
    bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@uni-b.example' }, 'America/New_York', NOW);
    a = await asUser(db, alice);
    b = await asUser(db, bob);
  });

  it('a user cannot list, read, change or delete another user’s data', async () => {
    const course = (await a('POST', '/api/courses', { name: 'Organic chemistry' })).body;
    const task = (await a('POST', '/api/tasks', { title: 'Problem set 4', type: 'assignment', course_id: course.id, estimated_minutes: 120 })).body;
    const session = (await a('POST', `/api/tasks/${task.id}/sessions`, { start_at: '2026-12-01T10:00:00Z', minutes: 60 })).body;
    const file = (await a('POST', `/api/tasks/${task.id}/files`, { name: 'Sheet', url: 'https://example.org/s.pdf' })).body;
    const rule = (await a('POST', '/api/recurrences', { title: 'Revise', type: 'revision', freq: 'daily', start_date: '2026-11-30' })).body;

    expect((await b('GET', '/api/tasks?status=all')).body).toEqual([]);
    expect((await b('GET', '/api/courses')).body).toEqual([]);
    expect((await b('GET', '/api/recurrences')).body).toEqual([]);
    expect((await b('GET', '/api/sessions?from=2026-11-01T00:00:00Z&to=2027-01-01T00:00:00Z')).body).toEqual([]);
    expect((await b('GET', '/api/overview')).body.workload.open_tasks).toBe(0);

    const denied = [
      ['GET', `/api/tasks/${task.id}`], ['PATCH', `/api/tasks/${task.id}`, { title: 'pwned', version: 1 }], ['DELETE', `/api/tasks/${task.id}`],
      ['PATCH', `/api/courses/${course.id}`, { name: 'pwned', version: 1 }], ['DELETE', `/api/courses/${course.id}`],
      ['PATCH', `/api/sessions/${session.id}`, { status: 'done', version: 1 }], ['DELETE', `/api/sessions/${session.id}`],
      ['POST', `/api/tasks/${task.id}/sessions`, { start_at: '2026-12-01T10:00:00Z', minutes: 30 }],
      ['POST', `/api/tasks/${task.id}/split`, { first_start: '2026-12-01T10:00:00Z' }],
      ['POST', `/api/tasks/${task.id}/files`, { name: 'x', url: 'https://example.org' }], ['DELETE', `/api/files/${file.id}`],
      ['PATCH', `/api/recurrences/${rule.id}`, { title: 'pwned', version: 1 }], ['DELETE', `/api/recurrences/${rule.id}`],
    ] as const;
    for (const [m, p, body] of denied) expect((await b(m, p, body)).status, `${m} ${p}`).toBe(404);

    // Referencing another user's course is rejected, not silently linked.
    expect((await b('POST', '/api/tasks', { title: 'x', type: 'other', course_id: course.id })).status).toBe(400);
    expect((await b('POST', '/api/recurrences', { title: 'x', type: 'other', freq: 'daily', start_date: '2026-11-30', course_id: course.id })).status).toBe(400);

    // Alice's data is untouched.
    const detail = (await a('GET', `/api/tasks/${task.id}`)).body;
    expect(detail.task.title).toBe('Problem set 4');
    expect(detail.sessions).toHaveLength(1);
    expect(detail.files).toHaveLength(1);

    // Exports contain only the caller's data.
    const exp = (await b('GET', '/api/export.json')).body;
    expect([exp.courses, exp.tasks, exp.study_sessions, exp.recurrence_rules].every((x: unknown[]) => x.length === 0)).toBe(true);
    expect((await b('GET', '/api/export.ics')).body).not.toContain('Problem set 4');
  });

  it('two users importing the same platform item get separate tasks', async () => {
    const snap = { source: 'moodle:uni:2026', window: null, items: [{
      externalId: '777', title: 'Shared course quiz', type: 'quiz' as const, dueAt: '2026-12-05T10:00:00.000Z',
      url: 'javascript:alert(1)', description: null, course: { externalId: 'CHEM1', name: 'Chemistry' },
    }] };
    await applySnapshot(db, alice.id, snap, NOW);
    await applySnapshot(db, bob.id, snap, NOW);
    const rows = (await db.prepare('SELECT user_id, url FROM tasks ORDER BY user_id').all<{ user_id: string; url: string | null }>()).results;
    expect(rows.map((r) => r.user_id).sort()).toEqual([alice.id, bob.id].sort());
    expect(rows.every((r) => r.url === null)).toBe(true); // non-http(s) links from adapters are dropped
    expect((await db.prepare('SELECT COUNT(*) n FROM courses').first<{ n: number }>())!.n).toBe(2);
  });

  it('user settings: timezone is validated and used for the overview', async () => {
    const v = (await a('GET', '/api/me')).body.version;
    expect((await a('PATCH', '/api/me', { timezone: 'Mars/Olympus', version: v })).status).toBe(400);
    expect((await a('PATCH', '/api/me', { timezone: 'Asia/Tokyo', week_start: 0, version: v })).body)
      .toMatchObject({ timezone: 'Asia/Tokyo', week_start: 0, version: v + 1 });
  });
});

describe('upgrading a single-user database (migrations 0002 and 0003)', () => {
  it('sign-in never assigns legacy rows: they stay invisible until the explicit claim', async () => {
    const files = migrationFiles();
    const db = createTestDb(files[0]);
    db.raw.exec(`INSERT INTO courses (id, name, color, created_at, updated_at) VALUES ('c1', 'Old course', '#123456', 't', 't');
      INSERT INTO tasks (id, title, course_id, type, created_at, updated_at) VALUES ('t1', 'Old task', 'c1', 'study', 't', 't');
      INSERT INTO study_sessions (id, task_id, start_at, end_at, created_at, updated_at) VALUES ('s1', 't1', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', 't', 't');
      INSERT INTO external_links (source, external_id, entity_type, entity_id, remote_json, first_seen_at, last_seen_at)
        VALUES ('moodle:x', 'item:1', 'task', 't1', '{}', 't', 't');`);
    for (const f of files.slice(1)) applyMigration(db.raw, f);
    const first = await resolveUser(db, { subject: 'access:first', email: 'first@example.org' }, 'UTC', NOW);
    const second = await resolveUser(db, { subject: 'access:second', email: 'second@example.org' }, 'UTC', NOW);
    const owners = (sql: string) => db.raw.prepare(sql).all().map((r) => (r as { user_id: string | null }).user_id);
    expect(owners('SELECT user_id FROM courses')).toEqual([null]);
    expect(owners('SELECT user_id FROM tasks')).toEqual([null]);
    expect(owners('SELECT user_id FROM external_links')).toEqual(['']);
    expect(second.id).not.toBe(first.id);
    expect((await resolveUser(db, { subject: 'access:first', email: 'first@example.org' }, 'UTC', NOW)).id).toBe(first.id);
    // Invisible to every user (ownership filter), including the first signed-in one.
    const ctx = { db, user: first, now: () => NOW, ring: null, icalAllowedHosts: [] };
    expect(await (await handleApi(ctx, new Request('http://x/api/tasks?status=all'))).json()).toEqual([]);
  });
});
