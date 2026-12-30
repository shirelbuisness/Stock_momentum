import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db';
import { updateTask } from '../src/repo/tasks';
import { resolveUser } from '../src/repo/users';
import { parseIcs } from '../src/sync/ical';
import { runSync } from '../src/sync/merge';
import { MoodleIcalAdapter } from '../src/sync/moodle-ical';
import { createTestDb } from './sqlite-d1';

// Hand-written feeds in the format Moodle uses. Nothing here is real student data.
const TZ = 'Asia/Jerusalem';
const NOW = '2026-12-01T08:00:00.000Z';
const URL_BASE = 'https://moodle.example/calendar/export_execute.php?authtoken=SECRET';
type Props = Record<string, string>;
const event = (uid: string, p: Props = {}) => {
  const all: Props = { SUMMARY: `Task ${uid}`, DTSTART: '20261205T100000Z', CATEGORIES: '1234567890 - Biology', ...p };
  return ['BEGIN:VEVENT', `UID:${uid}@moodle.example`, ...Object.entries(all).map(([k, v]) => (k.startsWith('RAW') ? v : `${k}:${v}`)), 'END:VEVENT'].join('\r\n');
};
const feed = (...events: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR', ''].join('\r\n');

let db: ReturnType<typeof createTestDb>;
let uid: string;
beforeEach(async () => {
  db = createTestDb();
  uid = (await resolveUser(db, { subject: 'test:u', email: 'u@example.org' }, TZ, NOW)).id;
});
const sync = (body: string | Response, o: { url?: string; db?: Db; now?: string } = {}) =>
  runSync(o.db ?? db, uid, new MoodleIcalAdapter('s', o.url ?? URL_BASE, TZ, {
    allowedHosts: ['moodle.example'], fetchFn: async () => (typeof body === 'string' ? new Response(body) : body),
  }), new Date(o.now ?? NOW));
const tasks = async () => (await db.prepare('SELECT * FROM tasks ORDER BY title').all<Record<string, any>>()).results;
const statuses = async () => (await db.prepare(`SELECT external_id, remote_status FROM external_links WHERE entity_type = 'task' ORDER BY external_id`)
  .all<{ external_id: string; remote_status: string }>()).results.map((r) => r.remote_status);

describe('duplicate and changed events', () => {
  it('uses the most recently modified copy, whatever the order', async () => {
    const old = event('1', { DTSTART: '20261205T100000Z', 'LAST-MODIFIED': '20261101T000000Z' });
    const fresh = event('1', { DTSTART: '20261208T100000Z', 'LAST-MODIFIED': '20261120T000000Z' });
    expect(await sync(feed(old, fresh))).toMatchObject({ ok: true, seen: 1, created: 1 });
    expect((await tasks())[0]!.due_at).toBe('2026-12-08T10:00:00.000Z');
    expect(await sync(feed(fresh, old))).toMatchObject({ created: 0, updated: 0 });
    expect(await tasks()).toHaveLength(1);
  });

  it('follows a moved deadline, but never erases one because a date became unreadable', async () => {
    await sync(feed(event('1')));
    expect(await sync(feed(event('1', { DTSTART: '20261206T100000Z' })))).toMatchObject({ updated: 1 });
    expect((await tasks())[0]!.due_at).toBe('2026-12-06T10:00:00.000Z');
    for (const bad of ['garbage', '20261306T100000Z', '20260231T100000Z', '20261206T250000Z']) {
      expect(await sync(feed(event('1', { DTSTART: bad })))).toMatchObject({ ok: true, updated: 0 });
    }
    expect((await tasks())[0]!.due_at).toBe('2026-12-06T10:00:00.000Z');
  });

  it('keeps one course when Moodle renames it', async () => {
    await sync(feed(event('1')));
    await sync(feed(event('1', { CATEGORIES: '1234567890 - Biology (2027)' }), event('2', { CATEGORIES: '1234567890 - Biology (2027)' })));
    const courses = (await db.prepare('SELECT name, code FROM courses').all()).results;
    expect(courses).toEqual([{ name: 'Biology (2027)', code: '1234567890' }]);
  });

  it('does not overwrite an edit saved while the import was running, and merges on the next run', async () => {
    await sync(feed(event('1')));
    const id = (await tasks())[0]!.id;
    const changed = feed(event('1', { SUMMARY: 'Renamed in Moodle', DTSTART: '20261209T100000Z' }));
    let raced = false;
    const racing: Db = {
      prepare: (sql) => db.prepare(sql),
      batch: async (stmts) => {
        // The user saves after the import has read the task and before it writes.
        if (!raced && stmts.some((s) => (s as unknown as { sql: string }).sql.startsWith('UPDATE tasks'))) {
          raced = true;
          await updateTask(db, uid, id, { title: 'Mine' }, 1, NOW);
        }
        return db.batch(stmts);
      },
    };
    await sync(changed, { db: racing });
    expect(raced).toBe(true);
    expect((await tasks())[0]).toMatchObject({ title: 'Mine', due_at: '2026-12-05T10:00:00.000Z', version: 2 });
    expect(await sync(changed)).toMatchObject({ updated: 1, conflicts: 1 });
    expect((await tasks())[0]).toMatchObject({ title: 'Mine', due_at: '2026-12-09T10:00:00.000Z' });
  });
});

describe('time zones', () => {
  const start = (line: string) => parseIcs(feed(event('1', { DTSTART: '', RAW: line })).replace('DTSTART:\r\n', ''), TZ)[0]!.start;
  it('handles the Israeli clock changes for UTC, floating, zoned and date-only values', () => {
    // Winter is UTC+2, summer UTC+3. In 2027 the clocks change on 26 March and 31 October.
    expect(start('DTSTART:20270325T235900')).toBe('2027-03-25T21:59:00.000Z');
    expect(start('DTSTART:20270326T235900')).toBe('2027-03-26T20:59:00.000Z');
    expect(start('DTSTART;TZID=Asia/Jerusalem:20271030T235900')).toBe('2027-10-30T20:59:00.000Z');
    expect(start('DTSTART;TZID=Asia/Jerusalem:20271031T235900')).toBe('2027-10-31T21:59:00.000Z');
    expect(start('DTSTART;VALUE=DATE:20270326')).toBe('2027-03-26T20:59:00.000Z');
    expect(start('DTSTART:20270326T205900Z')).toBe('2027-03-26T20:59:00.000Z');
    expect(start('DTSTART;TZID=America/New_York:20270115T120000')).toBe('2027-01-15T17:00:00.000Z');
  });
  it('ignores the properties of an alarm inside an event', () => {
    const alarm = 'BEGIN:VALARM\r\nDESCRIPTION:Reminder\r\nSUMMARY:Alarm\r\nEND:VALARM';
    const e = event('1', { RAW1: alarm, DESCRIPTION: 'Real text' });
    expect(parseIcs(feed(e), TZ)[0]).toMatchObject({ summary: 'Task 1', description: 'Real text' });
    // An alarm before the real properties must not win either.
    expect(parseIcs(feed(event('1').replace('SUMMARY', `${alarm}\r\nSUMMARY`)), TZ)[0]!).toMatchObject({ summary: 'Task 1', description: null });
  });
});

describe('deleted events', () => {
  it('flags a deleted or cancelled event, keeps the task, and clears the flag when it returns', async () => {
    const both = feed(event('1'), event('2'));
    await sync(both);
    expect(await sync(feed(event('1')))).toMatchObject({ missing: 1 });
    expect(await statuses()).toEqual(['present', 'missing']);
    await sync(both);
    expect(await statuses()).toEqual(['present', 'present']);
    expect(await sync(feed(event('1'), event('2', { STATUS: 'CANCELLED' })))).toMatchObject({ missing: 1 });
    expect(await tasks()).toHaveLength(2);
  });

  it('flags nothing when the link covers only this week', async () => {
    const url = (range: string) => `${URL_BASE}&preset_time=${range}`;
    await sync(feed(event('1'), event('2')), { url: url('weeknow') });
    expect(await sync(feed(event('1')), { url: url('weeknow') })).toMatchObject({ ok: true, missing: 0 });
    expect(await sync(feed(event('1')), { url: url('recentupcoming') })).toMatchObject({ ok: true, missing: 1 });
  });

  it('refuses a feed that suddenly lost everything, but accepts a small one becoming empty', async () => {
    await sync(feed(event('1'), event('2'), event('3')));
    expect(await sync(feed())).toMatchObject({ ok: false, error: 'feed_emptied' });
    expect(await statuses()).toEqual(['present', 'present', 'present']);
    await sync(feed(event('1')));
    expect(await sync(feed())).toMatchObject({ ok: true, missing: 1 });
  });
});

describe('a feed that fails or expires', () => {
  const cases: [string, () => string | Response, string][] = [
    ['expired token (Moodle answers 200)', () => 'Invalid authentication', 'feed_link_rejected'],
    ['401', () => new Response('no', { status: 401 }), 'feed_link_rejected'],
    ['403', () => new Response('no', { status: 403 }), 'feed_link_rejected'],
    ['404', () => new Response('no', { status: 404 }), 'feed_http_status'],
    ['503', () => new Response('no', { status: 503 }), 'feed_http_status'],
    ['login page', () => '<html>BEGIN:VCALENDAR</html>', 'feed_not_calendar'],
    ['empty body', () => '', 'feed_not_calendar'],
    ['download cut off', () => feed(event('1'), event('2')).slice(0, -60), 'feed_incomplete'],
  ];
  it.each(cases)('%s: reports a fixed code, changes no data, and recovers', async (_name, body, code) => {
    const good = feed(event('1'), event('2'));
    await sync(good);
    const before = [await tasks(), await statuses()];
    expect(await sync(body())).toMatchObject({ ok: false, error: code });
    expect([await tasks(), await statuses()]).toEqual(before);
    const runs = JSON.stringify((await db.prepare('SELECT * FROM sync_runs').all()).results);
    expect(runs).not.toContain('SECRET');
    expect(await sync(good)).toMatchObject({ ok: true, created: 0, updated: 0, missing: 0 });
  });
});
