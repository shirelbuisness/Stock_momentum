/**
 * Destination policy for user-supplied calendar feeds.
 *
 * Why this is strict: the Worker would otherwise issue HTTPS requests to any host an
 * authenticated user names, and return fragments of the response through the API. A
 * deployment therefore has to name the calendar hosts it trusts (ICAL_ALLOWED_HOSTS).
 * With none configured, feeds cannot be connected at all (fail closed).
 *
 * This is an exact-host allowlist, checked on input and again before every fetch. It is
 * not a substitute for network controls: the Workers runtime does not let code pin the
 * resolved IP address, so DNS answers for an allowed name are trusted as the platform
 * provides them.
 */
import { ValidationError } from '../domain/validate';

export const MAX_URL_LENGTH = 2048;

/** Parses ICAL_ALLOWED_HOSTS: comma-separated exact host names, lowercase. */
export function parseAllowedHosts(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && isPlausibleHostName(s));
}

/** A DNS name with at least one dot, no IP literal, no trailing dot. */
function isPlausibleHostName(h: string): boolean {
  if (h.length > 253 || !h.includes('.') || h.endsWith('.')) return false;
  if (/^[\d.]+$/.test(h)) return false; // IPv4 literal (and anything made only of digits and dots)
  if (h.includes(':') || h.startsWith('[')) return false; // IPv6 literal
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h);
}

/**
 * Validates and normalises a feed URL. Returns the canonical URL and host.
 * Throws ValidationError with a message that never echoes the URL.
 */
export function parseFeedUrl(raw: string, allowedHosts: string[]): { url: string; host: string } {
  if (raw.length > MAX_URL_LENGTH) throw new ValidationError('url', `must be at most ${MAX_URL_LENGTH} characters`);
  // Characters that parsers disagree on (backslashes, whitespace, controls) are refused
  // outright instead of being normalised into a different host.
  if (/[\\\s\u0000-\u001f\u007f]/.test(raw)) throw new ValidationError('url', 'contains characters that are not allowed');
  let u: URL;
  try { u = new URL(raw); } catch { throw new ValidationError('url', 'must be a valid URL'); }
  if (u.protocol !== 'https:') throw new ValidationError('url', 'must use https');
  if (u.username || u.password) throw new ValidationError('url', 'must not contain credentials');
  if (u.port && u.port !== '443') throw new ValidationError('url', 'must use the default https port');
  const host = u.hostname.toLowerCase();
  if (!isPlausibleHostName(host)) throw new ValidationError('url', 'must name a public host, not an address or a single-word name');
  if (allowedHosts.length === 0) {
    throw new ValidationError('url', 'calendar feeds are not enabled on this server (ICAL_ALLOWED_HOSTS is empty)');
  }
  if (!allowedHosts.includes(host)) throw new ValidationError('url', 'this calendar host is not allowed on this server');
  return { url: u.toString(), host };
}

/** Errors whose code (never the URL or response text) may be shown to users and stored. */
export class FeedError extends Error {
  constructor(public readonly code: FeedErrorCode) {
    super(code);
  }
}

export type FeedErrorCode =
  | 'feed_unreachable'     // network failure or timeout
  | 'feed_redirect'        // the feed answered with a redirect; redirects are not followed
  | 'feed_http_status'     // non-200 answer
  | 'feed_too_large'       // body or event count over the limit
  | 'feed_not_calendar'    // body is not an iCalendar document
  | 'feed_host_not_allowed'
  | 'moodle_login_failed'  // the login page refused the username or password
  | 'moodle_mfa_required'  // the login asked for a second factor (code), which can't be automated
  | 'moodle_unexpected_page' // the login or a Moodle page looked different from what we expect
  | 'import_failed';       // anything else; details are not stored

/** Stored and shown to users: a fixed vocabulary, so no response text or URL can leak. */
export function safeErrorCode(e: unknown): FeedErrorCode | 'secret_unreadable' | 'sync_in_progress' {
  if (e instanceof FeedError) return e.code;
  if (e instanceof Error && e.message === 'stored secret cannot be opened; reconnect the integration') return 'secret_unreadable';
  return 'import_failed';
}
