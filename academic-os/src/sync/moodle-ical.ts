import type { TaskType } from '../domain/types';
import { parseIcs, type IcsEvent } from './ical';
import { FeedError, parseFeedUrl } from './url-policy';
import type { ExternalItem, SourceAdapter, SourceSnapshot } from './types';

/**
 * Moodle calendar-export adapter.
 *
 * Checked against a real TAU calendar export on 2026-12-30: UID = "<eventid>@<host>",
 * CATEGORIES = "<course number> - <course name>", DTSTART = the deadline. The export has
 * no topics, grades or files.
 *
 * The export URL embeds a per-user authtoken. It is a secret: stored only encrypted,
 * never in logs, errors or the frontend.
 */

/** Best-effort type from the event title. Moodle's iCal export carries no module type. */
export function guessType(summary: string): TaskType {
  const s = summary.toLowerCase();
  if (/quiz|בוחן|מבדק/.test(s)) return 'quiz';
  if (/exam|מבחן|בחינה/.test(s)) return 'exam_prep';
  if (/assignment|is due|submission|להגשה|הגשה|מטלה|תרגיל/.test(s)) return 'assignment';
  if (/lecture|הרצאה/.test(s)) return 'lecture';
  return 'other';
}

const ENTITIES: Record<string, string> = { quot: '"', '#34': '"', '#39': "'", '#039': "'", apos: "'", lt: '<', gt: '>', nbsp: ' ', amp: '&' };

/** Moodle's wording around the activity name ("X is due", "יש להגיש את 'X'"): the app shows deadlines itself. */
const WRAPPERS = [
  /^יש להגיש את '(.+)'$/, /^נדרשת השלמה של (.+)$/, /^תאריך הגשה (.+)$/, /^(.+) is due$/, /^(.+) closes$/,
];

/** The activity name, without Moodle's wording and with the HTML entities it leaves in titles decoded. */
export function cleanTitle(summary: string): string {
  const s = summary.replace(/&(quot|#0?39|#34|apos|lt|gt|nbsp|amp);/g, (_, e: string) => ENTITIES[e]!).trim();
  for (const re of WRAPPERS) {
    const m = re.exec(s);
    if (m) return m[1]!.trim();
  }
  return s;
}

export function eventToItem(e: IcsEvent): ExternalItem | null {
  const id = e.uid.split('@')[0]?.trim();
  if (!id || !e.summary) return null;
  // A quiz has separate "opens" and "closes" events. Opening is not a deadline.
  if (e.cancelled || / opens$/.test(e.summary)) return null;
  const shortname = e.categories[0] ?? null;
  const numbered = shortname ? /^(\d{6,})\s*-\s*(.+)$/.exec(shortname) : null;
  return {
    externalId: id,
    title: cleanTitle(e.summary),
    type: guessType(e.summary),
    // Moodle puts the deadline in DTSTART (duration 0 for due dates).
    dueAt: e.start ?? undefined,
    url: e.url && /^https:\/\//.test(e.url) ? e.url : null,
    description: e.description ? e.description.slice(0, 5000) : null,
    // A course number survives a renamed course, so it is the identity when there is one.
    course: shortname ? { externalId: numbered?.[1] ?? shortname, name: numbered?.[2] ?? shortname, code: numbered?.[1] ?? null } : null,
  };
}

/** One event per id: the most recently modified copy, or the first when that does not decide it. */
export function latestPerUid(events: IcsEvent[]): IcsEvent[] {
  const by = new Map<string, IcsEvent>();
  for (const e of events) {
    const id = e.uid.split('@')[0]!.trim();
    const kept = by.get(id);
    if (!kept || (e.lastModified ?? '') > (kept.lastModified ?? '')) by.set(id, e);
  }
  return [...by.values()];
}

/** Moodle's "this week" style exports leave out later items, so absence from them proves nothing. */
export function coversUpcoming(url: string): boolean {
  const range = new URL(url).searchParams.get('preset_time');
  return range === null || range === 'recentupcoming' || range === 'custom';
}

/** Only items due in this window are expected in every "recent and upcoming" export. */
const MISSING_WINDOW_DAYS = 14;

/**
 * Limits chosen for the Workers CPU budget. Measured in Node (not in Workers): parsing
 * 2,000 events / 900 KB took ~19 ms, so the event cap is 500 to keep one import far from
 * the limit. A personal calendar export is normally far below this. Raise it only after
 * measuring in the deployed runtime.
 */
export const FEED_LIMITS = {
  timeoutMs: 10_000,
  maxBytes: 2 * 1024 * 1024,
  maxEvents: 500,
} as const;

/**
 * Reads a response body with a hard byte cap. Stops as soon as the cap is exceeded, so a
 * huge response cannot exhaust Worker memory.
 */
export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      throw new FeedError('feed_unreachable'); // includes the timeout abort
    }
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new FeedError('feed_too_large');
    }
    out += decoder.decode(chunk.value, { stream: true });
  }
  return out + decoder.decode();
}

export interface FeedOptions {
  fetchFn?: typeof fetch;
  /** Exact host names this deployment trusts (ICAL_ALLOWED_HOSTS). Checked before every fetch. */
  allowedHosts: string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxEvents?: number;
}

/**
 * Calendar-feed adapter (generic iCalendar; Moodle calendar exports are one such feed).
 *
 * Safety properties, all enforced here rather than by the caller:
 *  - the URL is re-validated against the host allowlist before the request;
 *  - redirects are not followed (a 3xx is an error), so no second destination is reached;
 *  - the request has a timeout and the body has a byte cap;
 *  - the event count is capped;
 *  - errors are FeedError codes: neither the URL nor any response text can appear in them.
 *
 * The feed URL is a bearer secret: it is passed in only for the request and never logged.
 */
export class MoodleIcalAdapter implements SourceAdapter {
  private readonly fetchFn: typeof fetch;
  private readonly opts: Required<Omit<FeedOptions, 'fetchFn'>>;

  constructor(
    readonly source: string,
    private readonly exportUrl: string,
    private readonly tz: string,
    options: FeedOptions,
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.opts = {
      allowedHosts: options.allowedHosts,
      timeoutMs: options.timeoutMs ?? FEED_LIMITS.timeoutMs,
      maxBytes: options.maxBytes ?? FEED_LIMITS.maxBytes,
      maxEvents: options.maxEvents ?? FEED_LIMITS.maxEvents,
    };
  }

  async fetchSnapshot(now: Date): Promise<SourceSnapshot> {
    let target: string;
    try {
      target = parseFeedUrl(this.exportUrl, this.opts.allowedHosts).url;
    } catch {
      throw new FeedError('feed_host_not_allowed');
    }
    let res: Response;
    try {
      res = await this.fetchFn(target, {
        headers: { accept: 'text/calendar' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch {
      throw new FeedError('feed_unreachable');
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new FeedError('feed_redirect');
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new FeedError(res.status === 401 || res.status === 403 ? 'feed_link_rejected' : 'feed_http_status');
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.opts.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new FeedError('feed_too_large');
    }
    const text = await readCapped(res, this.opts.maxBytes);
    if (!/^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text)) {
      // Moodle answers a bad token with status 200 and this one line of text.
      throw new FeedError(/^\s*invalid authentication/i.test(text) ? 'feed_link_rejected' : 'feed_not_calendar');
    }
    // A truncated download would make the items after the cut look deleted.
    if (!/END:VCALENDAR\s*$/i.test(text)) throw new FeedError('feed_incomplete');
    const events = parseIcs(text, this.tz);
    if (events.length > this.opts.maxEvents) throw new FeedError('feed_too_large');
    const items = latestPerUid(events).map(eventToItem).filter((x): x is ExternalItem => x !== null);
    const from = new Date(now.getTime() + 86_400_000).toISOString();
    const to = new Date(now.getTime() + MISSING_WINDOW_DAYS * 86_400_000).toISOString();
    return { source: this.source, items, window: coversUpcoming(target) ? { from, to } : null };
  }
}
