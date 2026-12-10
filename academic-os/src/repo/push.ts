import { newId, type Db } from '../db';
import { quoteFor } from '../domain/quotes';
import { addDays, localDate, localTime, weekday } from '../domain/time';
import { asObject, read, ValidationError } from '../domain/validate';
import { b64u, isPushEndpoint, sendPush, type SendOutcome, type VapidKeys } from '../push/webpush';
import { getOverview } from './overview';
import { materializeReviews } from './topics';
import { getUser, type User } from './users';
import { weeklyMessage, weeklySummary } from './weekly';
import { HttpError } from './util';

export interface PushConfig { keys: VapidKeys; fetchFn?: typeof fetch }

/** A device is dropped after this many failed sends in a row (the push service keeps rejecting it). */
const MAX_FAILURES = 5;
/** The reminder goes out in the first cron run at or after the chosen hour, but not later than this. */
const SEND_WINDOW_HOURS = 3;
const MAX_DEVICES = 10;

export function parseSubscription(body: unknown) {
  const o = asObject(body);
  const endpoint = read.string(o, 'endpoint', { required: true, max: 1000 })!;
  if (!isPushEndpoint(endpoint)) throw new ValidationError('endpoint', 'is not a known browser push service');
  const keys = asObject(o.keys);
  const p256dh = read.string(keys, 'p256dh', { required: true, max: 200 })!;
  const auth = read.string(keys, 'auth', { required: true, max: 100 })!;
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh)) throw new ValidationError('keys.p256dh', 'is not a P-256 public key');
  if (!/^[A-Za-z0-9_-]{16,32}$/.test(auth)) throw new ValidationError('keys.auth', 'is not an auth secret');
  return { endpoint, p256dh, auth };
}

export async function countDevices(db: Db, userId: string): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').bind(userId).first<{ n: number }>())!.n;
}

/**
 * Saves this browser's subscription. An endpoint is one browser profile, so if another account
 * registered it earlier (shared device, user switched), it moves to the caller.
 */
export async function saveSubscription(db: Db, userId: string, sub: ReturnType<typeof parseSubscription>, now: string) {
  // The key must be a real P-256 point, or every send to this device would fail.
  try {
    await crypto.subtle.importKey('raw', b64u.decode(sub.p256dh), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  } catch {
    throw new ValidationError('keys.p256dh', 'is not a P-256 public key');
  }
  const mine = await db.prepare('SELECT id FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').bind(sub.endpoint, userId).first();
  if (!mine && (await countDevices(db, userId)) >= MAX_DEVICES) {
    throw new HttpError(409, 'too_many_devices', `Reminders can go to at most ${MAX_DEVICES} devices. Turn them off on one first.`);
  }
  await db.batch([
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint),
    db.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(newId(), userId, sub.endpoint, sub.p256dh, sub.auth, now),
  ]);
  return { devices: await countDevices(db, userId) };
}

export async function deleteSubscription(db: Db, userId: string, body: unknown) {
  const endpoint = read.string(asObject(body), 'endpoint', { required: true, max: 1000 })!;
  await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').bind(endpoint, userId).run();
  return { devices: await countDevices(db, userId) };
}

export interface Reminder { title: string; body: string; url: string }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The morning message: what is planned today, which reviews are due, the next exam, what is
 * overdue. Null when there is nothing to say (no message on an empty day).
 */
export async function buildReminder(db: Db, user: User, now: string): Promise<Reminder | null> {
  const tz = user.timezone;
  await materializeReviews(db, user.id, tz, now);
  const o = await getOverview(db, user.id, now, tz, user.daily_study_minutes);
  const today = o.today;
  const sessions = o.agenda.filter((s) => s.status === 'planned' && localDate(s.start_at, tz) === today && s.task_status !== 'done');
  const dueNow = [...o.buckets.overdue, ...o.buckets.today];
  const reviews = dueNow.filter((t) => t.review_topic_id && t.status !== 'done');
  const overdue = o.buckets.overdue.filter((t) => !t.review_topic_id && t.status !== 'done');
  const examCutoff = addDays(today, 14);
  const exam = [...o.buckets.today, ...o.buckets.week, ...o.buckets.later]
    .filter((t) => (t.type === 'exam_prep' || t.type === 'quiz') && t.due_at && t.status !== 'done' && !t.review_topic_id)
    .filter((t) => localDate(t.due_at!, tz) <= examCutoff)
    .sort((a, b) => a.due_at!.localeCompare(b.due_at!))[0];

  const head: string[] = [];
  if (sessions.length) head.push(plural(sessions.length, 'study session'));
  if (reviews.length) head.push(plural(reviews.length, 'review'));
  const lines: string[] = [];
  if (sessions.length) {
    const first = [...sessions].sort((a, b) => a.start_at.localeCompare(b.start_at))[0]!;
    lines.push(`First at ${localTime(first.start_at, tz)}: ${first.task_title}.`);
  }
  if (reviews.length) lines.push(`Review: ${reviews.slice(0, 3).map((r) => r.title.replace(/^(First review|Review): /, '')).join(', ')}${reviews.length > 3 ? '…' : ''}.`);
  if (exam) {
    const days = Math.round((Date.parse(`${localDate(exam.due_at!, tz)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    lines.push(`${exam.title} ${days === 0 ? 'is today' : days === 1 ? 'is tomorrow' : `in ${days} days`}.`);
  }
  if (overdue.length) lines.push(`${plural(overdue.length, 'task')} overdue.`);
  if (!lines.length) return null;
  const q = quoteFor(today);
  return {
    title: head.length ? `Today: ${head.join(' · ')}` : 'Academic OS',
    body: `${lines.join(' ').slice(0, 300)}\n\n“${q.text}” (${q.author})`,
    url: '/#/overview',
  };
}

async function deliver(db: Db, userId: string, msg: object, cfg: PushConfig, now: string) {
  const subs = (await db.prepare('SELECT id, endpoint, p256dh, auth, failures FROM push_subscriptions WHERE user_id = ?')
    .bind(userId).all<{ id: string; endpoint: string; p256dh: string; auth: string; failures: number }>()).results;
  const out: SendOutcome[] = [];
  for (const s of subs) {
    let r: SendOutcome;
    try {
      r = await sendPush(s, msg, cfg.keys, Date.parse(now), cfg.fetchFn);
    } catch (e) {
      // Keys are checked on save, so this is our bug or a bad server key, not the device's: keep it.
      console.error('push encrypt/sign failed', e instanceof Error ? e.message : 'unknown');
      r = 'failed';
    }
    out.push(r);
    if (r === 'ok') {
      await db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE id = ?').bind(now, s.id).run();
    } else if (r === 'gone' || s.failures + 1 >= MAX_FAILURES) {
      await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(s.id).run();
    } else {
      await db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?').bind(s.id).run();
    }
  }
  return { sent: out.filter((x) => x === 'ok').length, failed: out.filter((x) => x !== 'ok').length };
}

/** "Send a test" in Settings: today's reminder, or a fixed line on an empty day. */
export async function sendTest(db: Db, userId: string, cfg: PushConfig | null, now: string) {
  if (!cfg) throw new HttpError(503, 'push_not_configured', 'Phone reminders need VAPID keys on the server.');
  if (!(await countDevices(db, userId))) throw new HttpError(409, 'no_devices', 'Turn reminders on in this browser first.');
  const user = await getUser(db, userId);
  const msg = (await buildReminder(db, user, now)) ?? { title: 'Academic OS', body: 'Reminders work. Nothing is due today.', url: '/#/overview' };
  return deliver(db, userId, msg, cfg, now);
}

/**
 * Cron, hourly: each user with reminders on gets one message per local day, in the first run
 * within SEND_WINDOW_HOURS after their hour, plus the weekly summary on Sundays.
 */
export async function sendDueReminders(db: Db, cfg: PushConfig, now: string): Promise<{ users: number; sent: number }> {
  const users = (await db.prepare(
    `SELECT u.* FROM users u WHERE u.reminder_hour IS NOT NULL
       AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = u.id)`,
  ).all<User>()).results;
  let n = 0;
  let sent = 0;
  for (const u of users) {
    const today = localDate(now, u.timezone);
    const hour = Number(localTime(now, u.timezone).slice(0, 2));
    if (hour < u.reminder_hour! || hour >= u.reminder_hour! + SEND_WINDOW_HOURS) continue;
    // Each message claims its day first, so a slow or overlapping run cannot send it twice.
    const claim = async (col: 'last_reminder_on' | 'last_weekly_on') => !!(await db.prepare(
      `UPDATE users SET ${col} = ? WHERE id = ? AND (${col} IS NULL OR ${col} <> ?)`,
    ).bind(today, u.id, today).run()).meta.changes;
    if (u.last_reminder_on !== today && await claim('last_reminder_on')) {
      try {
        const msg = await buildReminder(db, u, now);
        if (msg) {
          n += 1;
          sent += (await deliver(db, u.id, msg, cfg, now)).sent;
        }
      } catch (e) {
        console.error('reminder failed', u.id, e instanceof Error ? e.message : 'unknown');
      }
    }
    // Sunday (the first day of the Israeli week): the weekly summary, as its own notification.
    if (weekday(today) === 0 && u.last_weekly_on !== today && await claim('last_weekly_on')) {
      try {
        sent += (await deliver(db, u.id, weeklyMessage(await weeklySummary(db, u, now)), cfg, now)).sent;
      } catch (e) {
        console.error('weekly summary failed', u.id, e instanceof Error ? e.message : 'unknown');
      }
    }
  }
  return { users: n, sent };
}
