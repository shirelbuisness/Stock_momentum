import { beforeEach, describe, expect, it } from 'vitest';
import { deleteTask, updateTask } from '../src/repo/tasks';
import { parseIcs } from '../src/sync/ical';
import { applySnapshot, runSync } from '../src/sync/merge';
import { cleanTitle, MoodleIcalAdapter, eventToItem } from '../src/sync/moodle-ical';
import type { ExternalItem, SourceSnapshot } from '../src/sync/types';
import type { Db, DbStatement } from '../src/db';
import { resolveUser } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

/** Wraps a Db and counts round trips (each query or batch) and statements inside batches. */
function counting(inner: Db) {
  const c = { roundTrips: 0, batchStatements: 0 };
  const wrap = (st: DbStatement): DbStatement => ({
    bind: (...v) => wrap(st.bind(...v)),
    all: () => { c.roundTrips++; return st.all(); },
    first: () => { c.roundTrips++; return st.first(); },
    run: () => { c.roundTrips++; return st.run(); },
    _inner: st,
  } as DbStatement);
  const db: Db = {
    prepare: (sql) => wrap(inner.prepare(sql)),
    batch: (stmts) => { c.roundTrips++; c.batchStatements += stmts.length; return inner.batch(stmts.map((x) => (x as any)._inner)); },
  };
  return { db, c };
}

// NOTE: all items below are hand-written test fixtures for the merge logic. They are not
// Moodle data and say nothing about whether TAU's real export looks like this.
const SRC = 'test-source';
const T0 = '2026-11-30T08:00:00.000Z';
const T1 = '2026-12-01T08:00:00.000Z';
const course = { externalId: 'C1', name: 'Course One' };
const item = (id: string, over: Partial<ExternalItem> = {}): ExternalItem => ({
  externalId: id, title: `Item ${id}`, type: 'assignment', dueAt: '2026-12-05T21:59:00.000Z',
  url: null, description: null, course, ...over,
});
const snap = (items: ExternalItem[], window: SourceSnapshot['window'] = null): SourceSnapshot => ({ source: SRC, items, window });

let db: ReturnType<typeof createTestDb>;
let uid: string;
beforeEach(async () => {
  db = createTestDb();
  uid = (await resolveUser(db, { subject: 'test:u1', email: 'u1@example.org' }, 'UTC', T0)).id;
});
const tasks = async () => (await db.prepare('SELECT * FROM tasks ORDER BY title').all<Record<string, unknown>>()).results;
const link = async (id: string) => db.prepare('SELECT * FROM external_links WHERE source = ? AND external_id = ?').bind(SRC, `item:${id}`).first<Record<string, string | null>>();

describe('sync merge', () => {
  it('imports once; repeated syncs create no duplicates', async () => {
    const r1 = await applySnapshot(db, uid, snap([item('1'), item('2'), item('1')]), T0);
    expect(r1).toMatchObject({ seen: 2, created: 2 });
    const r2 = await applySnapshot(db, uid, snap([item('1'), item('2')]), T1);
    expect(r2).toMatchObject({ seen: 2, created: 0, updated: 0 });
    expect(await tasks()).toHaveLength(2);
    expect((await db.prepare('SELECT COUNT(*) n FROM courses').first<{ n: number }>())!.n).toBe(1);
    expect((await tasks())[0]!.source).toBe('moodle');
  });

  it('remote changes update untouched fields; user edits win and are recorded as conflicts', async () => {
    await applySnapshot(db, uid, snap([item('1')]), T0);
    const [t] = await tasks();
    await updateTask(db, uid, t!.id as string, { title: 'My title', priority: 1, estimated_minutes: 90, status: 'in_progress' }, 1, T0);

    const r = await applySnapshot(db, uid, snap([item('1', { title: 'Renamed upstream', dueAt: '2026-12-06T21:59:00.000Z' })]), T1);
    expect(r).toMatchObject({ updated: 1, conflicts: 1 });
    const [after] = await tasks();
    expect(after).toMatchObject({
      title: 'My title',                    // user-edited: kept
      due_at: '2026-12-06T21:59:00.000Z',   // untouched: follows Moodle
      priority: 1, estimated_minutes: 90, status: 'in_progress', // user-owned: never written
    });
    expect(JSON.parse((await link('1'))!.conflicts_json!)).toEqual([{ field: 'title', local: 'My title', remote: 'Renamed upstream' }]);

    // When the user's value later matches upstream, the conflict clears.
    await applySnapshot(db, uid, snap([item('1', { title: 'My title', dueAt: '2026-12-06T21:59:00.000Z' })]), T1);
    expect((await link('1'))!.conflicts_json).toBeNull();
  });

  it('missing items are flagged, never deleted, and only inside the snapshot window', async () => {
    await applySnapshot(db, uid, snap([item('in', { dueAt: '2026-12-03T10:00:00.000Z' }), item('old', { dueAt: '2026-11-01T10:00:00.000Z' })]), T0);
    const window = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' };
    const r = await applySnapshot(db, uid, snap([], window), T1);
    expect(r.missing).toBe(1);
    expect((await link('in'))!.remote_status).toBe('missing');
    expect((await link('old'))!.remote_status).toBe('present');
    expect(await tasks()).toHaveLength(2);
    // It comes back → present again.
    await applySnapshot(db, uid, snap([item('in', { dueAt: '2026-12-03T10:00:00.000Z' })], window), T1);
    expect((await link('in'))!).toMatchObject({ remote_status: 'present', missing_since: null });
  });

  it('a task the user deleted is not resurrected', async () => {
    await applySnapshot(db, uid, snap([item('1')]), T0);
    await deleteTask(db, uid, (await tasks())[0]!.id as string);
    await applySnapshot(db, uid, snap([item('1', { title: 'changed' })]), T1);
    expect(await tasks()).toHaveLength(0);
  });

  it('course renames follow upstream unless the user renamed the course', async () => {
    await applySnapshot(db, uid, snap([item('1')]), T0);
    await applySnapshot(db, uid, snap([item('1', { course: { externalId: 'C1', name: 'Course 1 (2026)' } })]), T1);
    expect((await db.prepare('SELECT name FROM courses').first<{ name: string }>())!.name).toBe('Course 1 (2026)');
    await db.prepare(`UPDATE courses SET name = 'Algorithms'`).run();
    await applySnapshot(db, uid, snap([item('1', { course: { externalId: 'C1', name: 'Something else' } })]), T1);
    expect((await db.prepare('SELECT name FROM courses').first<{ name: string }>())!.name).toBe('Algorithms');
  });

  it('runSync records success and errors in sync_runs', async () => {
    const ok = await runSync(db, uid, { source: SRC, fetchSnapshot: async () => snap([item('1')]) }, new Date(T0));
    expect(ok).toMatchObject({ ok: true, created: 1 });
    const bad = await runSync(db, uid, { source: SRC, fetchSnapshot: async () => { throw new Error('boom'); } }, new Date(T1));
    // Raw messages are never stored: only a fixed code (see url-policy.ts).
    expect(bad).toMatchObject({ ok: false, error: 'import_failed' });
    const runs = (await db.prepare('SELECT status, error FROM sync_runs ORDER BY started_at').all()).results;
    expect(runs).toEqual([{ status: 'ok', error: null }, { status: 'error', error: 'import_failed' }]);
  });
});

describe('iCalendar parsing (generic RFC 5545 fixture)', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:4242@example.org', 'SUMMARY:Homework 3 is due', 'DESCRIPTION:Line one\\nline two\\, with comma',
    ' continued', 'DTSTART:20261205T215900Z', 'CATEGORIES:CS101', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:77@example.org', 'SUMMARY:Local time event', 'DTSTART;TZID=Asia/Jerusalem:20261210T100000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:78@example.org', 'SUMMARY:All day', 'DTSTART;VALUE=DATE:20261211', 'END:VEVENT',
    'BEGIN:VEVENT', 'SUMMARY:no uid is skipped', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('unfolds, unescapes and normalises dates to UTC', () => {
    const ev = parseIcs(ics, 'Asia/Jerusalem');
    expect(ev).toHaveLength(3);
    expect(ev[0]).toMatchObject({ uid: '4242@example.org', description: 'Line one\nline two, with commacontinued', start: '2026-12-05T21:59:00.000Z', categories: ['CS101'] });
    expect(ev[1]!.start).toBe('2026-12-10T08:00:00.000Z');
    expect(ev[2]!.start).toBe('2026-12-11T21:59:00.000Z'); // date-only → 23:59 local
    expect(eventToItem(ev[0]!)).toMatchObject({ externalId: '4242', type: 'assignment', course: { externalId: 'CS101' } });
  });

  it('adapter rejects non-calendar responses without leaking the URL', async () => {
    const secretUrl = 'https://moodle.example/calendar/export_execute.php?userid=1&authtoken=SECRET';
    const opts = (fetchFn: typeof fetch) => ({ allowedHosts: ['moodle.example'], fetchFn });
    const a = new MoodleIcalAdapter('s', secretUrl, 'Asia/Jerusalem', opts(async () => new Response('Invalid authentication', { status: 200 })));
    await expect(a.fetchSnapshot(new Date(T0))).rejects.toThrow('feed_link_rejected');
    const html = new MoodleIcalAdapter('s', secretUrl, 'Asia/Jerusalem', opts(async () => new Response('<html>login</html>', { status: 200 })));
    await expect(html.fetchSnapshot(new Date(T0))).rejects.toThrow('feed_not_calendar');
    const b = new MoodleIcalAdapter('s', secretUrl, 'Asia/Jerusalem', opts(async () => { throw new Error(`failed ${secretUrl}`); }));
    const err = await b.fetchSnapshot(new Date(T0)).catch((e: Error) => e.message);
    expect(err).toBe('feed_unreachable');
    const c = new MoodleIcalAdapter('s', secretUrl, 'Asia/Jerusalem', opts(async () => new Response(ics, { status: 200 })));
    expect((await c.fetchSnapshot(new Date(T0))).items).toHaveLength(3);
  });
});

describe('sync query budget (regression: no per-item queries)', () => {
  it('round trips do not grow with the number of items; an unchanged re-sync writes almost nothing', async () => {
    const items = Array.from({ length: 60 }, (_, i) => item(String(i), { course: { externalId: `C${i % 5}`, name: `Course ${i % 5}` } }));
    const first = counting(db);
    await applySnapshot(first.db, uid, snap(items), T0);
    expect(first.c.roundTrips).toBeLessThanOrEqual(6);

    const again = counting(db);
    const r = await applySnapshot(again.db, uid, snap(items), T1);
    expect(r).toMatchObject({ seen: 60, created: 0, updated: 0 });
    expect(again.c.roundTrips).toBeLessThanOrEqual(6);
    expect(again.c.batchStatements).toBe(2); // one bulk last_seen update for courses, one for tasks
    const seen = (await db.prepare(`SELECT COUNT(*) n FROM external_links WHERE last_seen_at = ?`).bind(T1).first<{ n: number }>())!.n;
    expect(seen).toBe(65); // 60 items + 5 courses
  });
});

describe('real Moodle export format (synthetic content)', () => {
  const ev = (summary: string, category = '0123456789 - מבנה - נתונים') =>
    ({ uid: '7@moodle.example', summary, start: '2026-12-05T21:59:00.000Z', categories: [category] }) as Parameters<typeof eventToItem>[0];
  it('splits the course number from the name and uses the number as identity', () => {
    expect(eventToItem(ev('x'))!.course).toEqual({ externalId: '0123456789', name: 'מבנה - נתונים', code: '0123456789' });
    expect(eventToItem(ev('x', 'CS101 - Intro'))!.course).toEqual({ externalId: 'CS101 - Intro', name: 'CS101 - Intro', code: null });
  });
  it('removes Moodle wording, decodes entities once, and still recognises the type', () => {
    expect(eventToItem(ev("יש להגיש את 'תרגיל 10'"))).toMatchObject({ title: 'תרגיל 10', type: 'assignment' });
    expect(eventToItem(ev("יש להגיש את 'Project'"))).toMatchObject({ title: 'Project' });
    expect(cleanTitle('נדרשת השלמה של &quot;פרק&quot; א')).toBe('"פרק" א');
    expect(cleanTitle('A &amp;lt; B')).toBe('A &lt; B');
    expect(cleanTitle('Lab 2 is due')).toBe('Lab 2');
    expect(cleanTitle('Plain title')).toBe('Plain title');
  });
  it('keeps when a quiz closes and ignores when it opens', () => {
    expect(eventToItem(ev('Lecture 1 Quiz opens'))).toBeNull();
    expect(eventToItem(ev('Lecture 1 Quiz closes'))).toMatchObject({ title: 'Lecture 1 Quiz', type: 'quiz' });
  });
});
