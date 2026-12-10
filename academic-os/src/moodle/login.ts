/**
 * Signs in to Moodle with the user's own username and password, the way a browser does:
 * Moodle's login page, then (for single sign-on sites) the university's login form, then
 * the SAML hand-back to Moodle. Works for Moodle's own login form too.
 *
 * STATUS: written against Moodle's and SAML's documented behaviour and tested against a
 * fake Moodle + identity provider. NOT YET TRIED against the real TAU login.
 *
 * Never logs or returns the password, cookies or page text: failures are fixed codes.
 */
import { FeedError } from '../sync/url-policy';
import { MoodleBrowser, parseForms, textOf, type Form, type Page } from './http';

export interface MoodleSession { browser: MoodleBrowser; site: URL; sesskey: string }

const MAX_STEPS = 10;

export function sesskeyOf(html: string): string | null {
  return /"sesskey"\s*:\s*"([A-Za-z0-9]{6,32})"/.exec(html)?.[1] ?? null;
}

const isPassword = (f: Form) => f.fields.some((x) => x.type === 'password');
const isSamlPost = (f: Form) => f.fields.some((x) => x.name === 'SAMLResponse' || x.name === 'SAMLRequest');
const OTP_RE = /\b(otp|one[- ]time|verification code|authenticator|passcode|sms code|second factor|2fa|mfa)\b|קוד אימות|קוד חד[- ]פעמי|סיסמה חד[- ]פעמית/i;

function encode(fields: [string, string][]) {
  const p = new URLSearchParams();
  for (const [k, v] of fields) p.append(k, v);
  return p;
}

async function submit(b: MoodleBrowser, f: Form, fields: [string, string][]): Promise<Page> {
  if (f.method === 'post') {
    return b.page(f.action, { method: 'POST', body: encode(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }
  const u = new URL(f.action);
  for (const [k, v] of fields) u.searchParams.append(k, v);
  return b.page(u);
}

/** The fields a browser would send: hidden and pre-filled ones, but at most one submit button. */
function baseFields(f: Form): [string, string][] {
  let submitUsed = false;
  const out: [string, string][] = [];
  for (const x of f.fields) {
    if (x.type === 'submit' || x.type === 'image') { if (submitUsed) continue; submitUsed = true; }
    if (x.type === 'password') continue;
    out.push([x.name, x.value]);
  }
  return out;
}

function fillCredentials(f: Form, username: string, password: string): [string, string][] {
  const texts = f.fields.filter((x) => ['text', 'email', 'tel', 'number'].includes(x.type));
  const user = texts.find((x) => /user|login|email|mail|ecom_user|^id$|name/i.test(x.name)) ?? texts[0];
  if (!user) throw new FeedError('moodle_unexpected_page');
  const pass = f.fields.find((x) => x.type === 'password')!;
  return baseFields(f).map(([k, v]): [string, string] => [k, k === user.name ? username : v]).concat([[pass.name, password]]);
}

export async function moodleLogin(site: URL, username: string, password: string, b: MoodleBrowser): Promise<MoodleSession> {
  const siteBase = new URL(site.toString().replace(/\/?$/, '/'));
  const onSite = (u: URL) => u.host === siteBase.host && u.pathname.startsWith(siteBase.pathname);
  let page = await b.page(new URL('login/index.php', siteBase));
  let sentCredentials = false;

  for (let step = 0; step < MAX_STEPS; step++) {
    const forms = parseForms(page.html, page.url);
    const key = sesskeyOf(page.html);
    if (onSite(page.url) && key && !forms.some(isPassword) && !/\/login\/index\.php/.test(page.url.pathname)) {
      return { browser: b, site: siteBase, sesskey: key };
    }
    const saml = forms.find(isSamlPost);
    if (saml) { page = await submit(b, saml, baseFields(saml)); continue; }
    const login = forms.find(isPassword);
    if (login) {
      if (sentCredentials) throw new FeedError('moodle_login_failed'); // the form came back: refused
      sentCredentials = true;
      page = await submit(b, login, fillCredentials(login, username, password));
      continue;
    }
    if (OTP_RE.test(textOf(page.html).slice(0, 20_000))) throw new FeedError('moodle_mfa_required');
    // Moodle's login page with a "log in with <university>" button instead of an automatic redirect.
    const sso = /href="([^"]*auth\/saml2\/login\.php[^"]*)"/i.exec(page.html);
    if (sso && onSite(page.url)) { page = await b.page(new URL(sso[1]!.replace(/&amp;/g, '&'), page.url)); continue; }
    // A page that only moves the browser on (auto-submitting form or script redirect).
    const auto = forms.find((f) => f.fields.every((x) => x.type === 'hidden' || x.type === 'submit'));
    if (auto && auto.fields.length) { page = await submit(b, auto, baseFields(auto)); continue; }
    const js = /(?:window|top|document)\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i.exec(page.html)
      ?? /<meta[^>]+http-equiv=["']?refresh["']?[^>]+url=([^"'>\s]+)/i.exec(page.html);
    if (js) { page = await b.page(new URL(js[1]!.replace(/&amp;/g, '&'), page.url)); continue; }
    throw new FeedError(sentCredentials ? 'moodle_login_failed' : 'moodle_unexpected_page');
  }
  throw new FeedError('moodle_unexpected_page');
}
