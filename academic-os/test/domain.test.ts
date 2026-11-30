import { describe, expect, it } from 'vitest';
import { occurrenceDates } from '../src/domain/recurrence';
import { addDays, localDate, localTime, weekday, zonedToUtc } from '../src/domain/time';
import { dueBucket, splitMinutes, taskProgress } from '../src/domain/workload';

const TZ = 'Asia/Jerusalem';

describe('time', () => {
  it('converts Jerusalem wall time to UTC in winter (+2) and summer (+3)', () => {
    expect(zonedToUtc('2026-12-01', '10:00', TZ)).toBe('2026-12-01T08:00:00.000Z');
    expect(zonedToUtc('2027-07-01', '10:00', TZ)).toBe('2027-07-01T07:00:00.000Z');
  });
  it('handles the spring-forward gap and the autumn repeated hour', () => {
    // Israel 2027: clocks jump 02:00 → 03:00 on Fri 26 Mar; fall back 02:00 → 01:00 on Sun 31 Oct.
    expect(zonedToUtc('2027-03-26', '02:30', TZ)).toBe('2027-03-26T00:30:00.000Z'); // = 03:30 IDT
    expect(zonedToUtc('2027-10-31', '01:30', TZ)).toBe('2027-10-30T22:30:00.000Z'); // earlier of the two
    expect(localTime('2027-03-26T00:30:00.000Z', TZ)).toBe('03:30');
  });
  it('local date crosses midnight correctly', () => {
    expect(localDate('2026-11-30T22:30:00.000Z', TZ)).toBe('2026-12-01');
    expect(localDate('2026-11-30T21:59:00.000Z', TZ)).toBe('2026-11-30');
    expect(weekday('2026-11-29')).toBe(0); // Sunday
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('recurrence', () => {
  it('weekly on Mon+Wed every 2 weeks, anchored on the start week', () => {
    const r = { freq: 'weekly' as const, interval: 2, by_weekday: '1,3', start_date: '2026-11-30', until_date: null };
    expect(occurrenceDates(r, '2026-11-29', '2026-12-20')).toEqual(['2026-11-30', '2026-12-02', '2026-12-14', '2026-12-16']);
    // Starting the window mid-cycle keeps the same grid.
    expect(occurrenceDates(r, '2026-12-05', '2026-12-20')).toEqual(['2026-12-14', '2026-12-16']);
  });
  it('daily every 3 days, respecting until_date', () => {
    const r = { freq: 'daily' as const, interval: 3, by_weekday: null, start_date: '2026-12-01', until_date: '2026-12-10' };
    expect(occurrenceDates(r, '2026-12-02', '2026-12-31')).toEqual(['2026-12-04', '2026-12-07', '2026-12-10']);
  });
  it('weekly without by_weekday uses the start weekday; empty when window precedes start', () => {
    const r = { freq: 'weekly' as const, interval: 1, by_weekday: null, start_date: '2026-12-03', until_date: null };
    expect(occurrenceDates(r, '2026-12-01', '2026-12-17')).toEqual(['2026-12-03', '2026-12-10', '2026-12-17']);
    expect(occurrenceDates(r, '2026-11-01', '2026-11-30')).toEqual([]);
  });
  it('is bounded even for a huge window', () => {
    const r = { freq: 'daily' as const, interval: 1, by_weekday: null, start_date: '2026-01-01', until_date: null };
    expect(occurrenceDates(r, '2026-01-01', '2099-01-01').length).toBe(400);
  });
});

describe('workload', () => {
  const now = '2026-12-01T10:00:00.000Z';
  const s = (start: string, end: string, status: 'planned' | 'done' | 'skipped', actual: number | null = null) =>
    ({ start_at: start, end_at: end, status, actual_minutes: actual });

  it('splits a 3h task into done / scheduled / unscheduled effort', () => {
    const p = taskProgress({ estimated_minutes: 180, status: 'todo' }, [
      s('2026-11-30T08:00:00.000Z', '2026-11-30T09:00:00.000Z', 'done', 50),    // 50 actual
      s('2026-12-01T06:00:00.000Z', '2026-12-01T07:00:00.000Z', 'done'),        // 60 planned length
      s('2026-12-02T08:00:00.000Z', '2026-12-02T08:30:00.000Z', 'planned'),     // 30 future
      s('2026-12-01T08:00:00.000Z', '2026-12-01T09:00:00.000Z', 'planned'),     // past, not done
      s('2026-12-03T08:00:00.000Z', '2026-12-03T09:00:00.000Z', 'skipped'),
    ], now);
    expect(p).toEqual({ estimated: 180, done: 110, remaining: 70, scheduled: 30, unscheduled: 40, overdueSessions: 1 });
  });
  it('closed tasks have no remaining effort; unestimated tasks report null', () => {
    expect(taskProgress({ estimated_minutes: 60, status: 'done' }, [], now).remaining).toBe(0);
    expect(taskProgress({ estimated_minutes: null, status: 'todo' }, [], now).remaining).toBeNull();
  });
  it('splitMinutes merges a too-short tail', () => {
    expect(splitMinutes(180, 60)).toEqual([60, 60, 60]);
    expect(splitMinutes(130, 60)).toEqual([60, 70]);
    expect(splitMinutes(100, 60)).toEqual([60, 40]);
    expect(splitMinutes(0, 60)).toEqual([]);
  });
  it('dueBucket', () => {
    expect(dueBucket(null, now, null, '2026-12-01', '2026-12-07')).toBe('none');
    expect(dueBucket('2026-12-01T09:00:00.000Z', now, '2026-12-01', '2026-12-01', '2026-12-07')).toBe('overdue');
    expect(dueBucket('2026-12-01T20:00:00.000Z', now, '2026-12-01', '2026-12-01', '2026-12-07')).toBe('today');
    expect(dueBucket('2026-12-05T20:00:00.000Z', now, '2026-12-05', '2026-12-01', '2026-12-07')).toBe('week');
    expect(dueBucket('2026-12-25T20:00:00.000Z', now, '2026-12-25', '2026-12-01', '2026-12-07')).toBe('later');
  });
});
