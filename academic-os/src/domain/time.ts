/**
 * Timezone helpers built on Intl only (no dependency). Instants are UTC ISO strings;
 * local dates are "YYYY-MM-DD" and local times "HH:MM" in an IANA timezone.
 */

/** Fallback only, for new users when the deployment sets no TIMEZONE. Users set their own. */
export const DEFAULT_TZ = 'UTC';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

function parts(ms: number, tz: string) {
  const p: Record<string, number> = {};
  for (const { type, value } of formatter(tz).formatToParts(new Date(ms))) {
    if (type !== 'literal') p[type] = Number(value);
  }
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Offset of `tz` from UTC at instant `ms`, in milliseconds (Jerusalem winter: +2h). */
export function tzOffsetMs(ms: number, tz: string): number {
  const p = parts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Converts a local wall-clock time to a UTC instant. For a time skipped by a DST
 * change the result is shifted forward by the gap; for a repeated time the earlier
 * instant is returned.
 */
export function zonedToUtc(date: string, time: string, tz: string): string {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // Two candidate offsets: the one before and after any transition near this time.
  const o1 = tzOffsetMs(wall - 12 * 3600_000, tz);
  const o2 = tzOffsetMs(wall + 12 * 3600_000, tz);
  for (const o of [Math.max(o1, o2), Math.min(o1, o2)]) {
    const t = wall - o;
    if (tzOffsetMs(t, tz) === o) return new Date(t).toISOString();
  }
  // Wall time falls in a DST gap: use the pre-transition offset, landing after the gap.
  return new Date(wall - Math.min(o1, o2)).toISOString();
}

/** Local calendar date of an instant. */
export function localDate(instant: string | number | Date, tz: string): string {
  const ms = typeof instant === 'number' ? instant : new Date(instant).getTime();
  const p = parts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function localTime(instant: string, tz: string): string {
  const p = parts(new Date(instant).getTime(), tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday (Israeli week starts Sunday). */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** End of a local day, used as the default deadline instant for date-only due dates. */
export function endOfLocalDay(date: string, tz: string): string {
  return zonedToUtc(date, '23:59', tz);
}

export function minutesBetween(startIso: string, endIso: string): number {
  return Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60_000);
}

export function addMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

const pad = (n: number) => String(n).padStart(2, '0');

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
