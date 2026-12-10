/**
 * A small browser for the Moodle login and API: a cookie jar, redirects followed by hand
 * (every hop is checked against the host allowlist), a timeout and a body size cap.
 * Nothing here logs URLs, cookies or bodies.
 */
import { FeedError } from '../sync/url-policy';

export const MOODLE_LIMITS = { timeoutMs: 15_000, maxHtmlBytes: 3 * 1024 * 1024, maxRedirects: 12 } as const;

interface Cookie { name: string; value: string; domain: string; path: string; hostOnly: boolean; secure: boolean }

export class CookieJar {
  private cookies: Cookie[] = [];

  /** Reads every Set-Cookie of a response. Cookies for another domain are ignored. */
  store(url: URL, res: Response) {
    const lines = typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie() as string[]
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
    for (const line of lines) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair!.indexOf('=');
      if (eq <= 0) continue;
      const c: Cookie = { name: pair!.slice(0, eq).trim(), value: pair!.slice(eq + 1).trim(), domain: url.hostname, path: '/', hostOnly: true, secure: false };
      let expired = false;
      for (const a of attrs) {
        const [k, v = ''] = a.split('=').map((s) => s.trim());
        const key = k!.toLowerCase();
        if (key === 'domain' && v) {
          const d = v.replace(/^\./, '').toLowerCase();
          if (url.hostname !== d && !url.hostname.endsWith(`.${d}`)) { expired = true; break; } // foreign domain
          c.domain = d; c.hostOnly = false;
        } else if (key === 'path' && v.startsWith('/')) c.path = v;
        else if (key === 'secure') c.secure = true;
        else if (key === 'max-age' && Number(v) <= 0) expired = true;
        else if (key === 'expires' && Date.parse(v) < Date.now()) expired = true;
      }
      this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
      if (!expired) this.cookies.push(c);
    }
  }

  header(url: URL): string | null {
    const host = url.hostname;
    const out = this.cookies.filter((c) => (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`))
      && url.pathname.startsWith(c.path) && (!c.secure || url.protocol === 'https:'));
    return out.length ? out.map((c) => `${c.name}=${c.value}`).join('; ') : null;
  }
}

export interface Page { url: URL; status: number; html: string; contentType: string }

export class MoodleBrowser {
  readonly jar = new CookieJar();
  constructor(private allowedHosts: string[], private fetchFn: typeof fetch = fetch) {}

  check(url: URL) {
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
      || !this.allowedHosts.includes(url.hostname.toLowerCase())) throw new FeedError('feed_host_not_allowed');
  }

  /** One request, no redirect handling. */
  async raw(url: URL, init: { method?: string; body?: string | URLSearchParams; headers?: Record<string, string> } = {}): Promise<Response> {
    this.check(url);
    const headers = new Headers(init.headers);
    const cookie = this.jar.header(url);
    if (cookie) headers.set('cookie', cookie);
    headers.set('user-agent', 'AcademicOS/1.0 (personal study planner)');
    let res: Response;
    try {
      res = await this.fetchFn(url.toString(), {
        method: init.method ?? 'GET', headers, body: init.body, redirect: 'manual',
        signal: AbortSignal.timeout(MOODLE_LIMITS.timeoutMs),
      });
    } catch {
      throw new FeedError('feed_unreachable');
    }
    this.jar.store(url, res);
    return res;
  }

  /** Follows redirects (each hop checked); a 303/302 after a POST becomes a GET. Returns the final response unread. */
  async follow(url: URL, init: { method?: string; body?: string | URLSearchParams; headers?: Record<string, string> } = {}): Promise<{ url: URL; res: Response }> {
    let cur = url;
    let opts = init;
    for (let i = 0; i <= MOODLE_LIMITS.maxRedirects; i++) {
      const res = await this.raw(cur, opts);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel().catch(() => undefined);
        cur = new URL(loc, cur);
        if (res.status !== 307 && res.status !== 308) opts = {};
        continue;
      }
      return { url: cur, res };
    }
    throw new FeedError('feed_redirect');
  }

  async page(url: URL, init: { method?: string; body?: string | URLSearchParams; headers?: Record<string, string> } = {}): Promise<Page> {
    const { url: final, res } = await this.follow(url, init);
    return { url: final, status: res.status, html: await readText(res, MOODLE_LIMITS.maxHtmlBytes), contentType: res.headers.get('content-type') ?? '' };
  }
}

export async function readText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try { chunk = await reader.read(); } catch { throw new FeedError('feed_unreachable'); }
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw new FeedError('feed_too_large'); }
    out += dec.decode(chunk.value, { stream: true });
  }
  return out + dec.decode();
}

// ---- tiny HTML helpers (no DOM in Workers; HTMLRewriter is streaming-only) ----

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const body = tag.replace(/^<\s*[a-zA-Z0-9]+/, '').replace(/\/?>$/, '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

export interface Form { action: URL; method: string; fields: { name: string; type: string; value: string }[] }

export function parseForms(html: string, base: URL): Form[] {
  const forms: Form[] = [];
  const re = /<form\b[^>]*>([\s\S]*?)<\/form>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const a = attrs(m[0].slice(0, m[0].indexOf('>') + 1));
    let action: URL;
    try { action = new URL(a.action || base.toString(), base); } catch { continue; }
    const fields: Form['fields'] = [];
    for (const t of m[1]!.match(/<(input|button)\b[^>]*>/gi) ?? []) {
      const x = attrs(t);
      if (!x.name) continue;
      const type = (x.type || (t.toLowerCase().startsWith('<button') ? 'submit' : 'text')).toLowerCase();
      if ((type === 'checkbox' || type === 'radio') && !('checked' in x)) continue;
      fields.push({ name: x.name, type, value: x.value ?? '' });
    }
    forms.push({ action, method: (a.method || 'get').toLowerCase(), fields });
  }
  return forms;
}

export function textOf(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
