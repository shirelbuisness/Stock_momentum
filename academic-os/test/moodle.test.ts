import { beforeEach, describe, expect, it } from 'vitest';
import { CookieJar, MoodleBrowser } from '../src/moodle/http';
import { moodleLogin } from '../src/moodle/login';
import { syncMoodleAccount, type FileStore, type MoodleConfig } from '../src/moodle/sync';
import { getAccountRow } from '../src/repo/moodle-account';
import { resolveUser, type User } from '../src/repo/users';
import { loadKeyRing, type KeyRing } from '../src/sync/secrets';
import { handleApi, type ApiContext } from '../src/worker/api';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-12-10T08:00:00.000Z';
const SITE = 'https://moodle.uni.example/2026/';
const HOSTS = ['moodle.uni.example', 'idp.uni.example'];
const PASSWORD = ' s3cret pass '; // spaces on purpose: must not be trimmed
type TestDb = ReturnType<typeof createTestDb>;

// ---------------------------------------------------------------- fake Moodle + university login
interface FakeOpts { mfa?: boolean; bigFile?: boolean; revision?: string }
function fakeUniversity(opts: FakeOpts = {}) {
  const log: string[] = [];
  let sessionOk = false;
  const html = (body: string, extra: Record<string, string> = {}) => new Response(`<!doctype html><html><body>${body}</body></html>`, { status: 200, headers: { 'content-type': 'text/html', ...extra } });
  const redirect = (loc: string, extra: Record<string, string> = {}) => new Response(null, { status: 303, headers: { location: loc, ...extra } });
  const loginForm = (err = '') => html(`${err}<form method="post" action="/nidp/saml2/sso?id=tau&amp;sid=0">
      <input type="hidden" name="option" value="credential"><input type="text" name="Ecom_User_ID">
      <input type="password" name="Ecom_Password"><input type="submit" name="login" value="Login"></form>`);
  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    const u = new URL(input);
    const method = init.method ?? 'GET';
    const cookie = new Headers(init.headers).get('cookie') ?? '';
    log.push(`${method} ${u.host}${u.pathname}`);
    if (u.host === 'moodle.uni.example') {
      const p = u.pathname.replace('/2026', '');
      const authed = sessionOk && cookie.includes('MoodleSession=abc');
      if (p === '/login/index.php') return redirect('https://idp.uni.example/nidp/saml2/sso?SAMLRequest=xyz', { 'set-cookie': 'MoodleSession=pre; path=/2026/; Secure' });
      if (p === '/auth/saml2/sp/saml2-acs.php/moodle' && method === 'POST') {
        const body = new URLSearchParams(String(init.body));
        if (body.get('SAMLResponse') !== 'PHNhbWw+') return html('bad');
        sessionOk = true;
        return redirect('/2026/my/', { 'set-cookie': 'MoodleSession=abc; path=/2026/; Secure; HttpOnly' });
      }
      if (!authed) return redirect('/2026/login/index.php');
      if (p === '/my/') return html('<script>M.cfg = {"wwwroot":"https://moodle.uni.example/2026","sesskey":"Sk3y12345"};</script>Dashboard');
      if (p === '/lib/ajax/service.php') {
        if (u.searchParams.get('sesskey') !== 'Sk3y12345') return Response.json([{ error: true, exception: { errorcode: 'invalidsesskey' } }]);
        const [call] = JSON.parse(String(init.body));
        if (call.methodname === 'core_course_get_enrolled_courses_by_timeline_classification') {
          return Response.json([{ error: false, data: { courses: call.args.classification === 'inprogress'
            ? [{ id: 101, fullname: 'Genetics', shortname: 'GEN-101' }, { id: 102, fullname: 'Statistics', shortname: 'STAT-2' }] : [] } }]);
        }
        if (call.methodname === 'core_calendar_get_action_events_by_timesort') {
          return Response.json([{ error: false, data: { events: [
            { id: 9001, name: 'Lab report 3 is due', activityname: 'Lab report 3', modulename: 'assign', timesort: 1797501600, url: 'https://moodle.uni.example/2026/mod/assign/view.php?id=601', course: { id: 101 } },
            { id: 9002, name: 'Quiz 4 closes', activityname: 'Quiz 4', modulename: 'quiz', timesort: 1797588000, url: 'https://moodle.uni.example/2026/mod/quiz/view.php?id=602', course: { id: 102 } },
            { id: 9003, name: 'Final exam (מבחן מסכם)', modulename: 'assign', timesort: 1800518400, url: null, course: { id: 101 } },
          ] } }]);
        }
        return Response.json([{ error: true, exception: { errorcode: 'unknown' } }]);
      }
      if (p === '/course/resources.php') {
        if (u.searchParams.get('id') === '101') {
          return html(`<table><tr><td><a href="https://moodle.uni.example/2026/mod/resource/view.php?id=501">Lecture 1 slides</a></td></tr>
            <tr><td><a href="https://moodle.uni.example/2026/mod/folder/view.php?id=502">Exercises</a></td></tr>
            <tr><td><a href="https://moodle.uni.example/2026/mod/resource/view.php?id=503">Sneaky</a></td></tr>
            ${opts.bigFile ? '<tr><td><a href="https://moodle.uni.example/2026/mod/resource/view.php?id=504">Recording</a></td></tr>' : ''}</table>`);
        }
        return html('<table></table>');
      }
      if (p === '/mod/resource/view.php') {
        const id = u.searchParams.get('id');
        if (id === '501') return redirect(`https://moodle.uni.example/2026/pluginfile.php/77/mod_resource/content/${opts.revision ?? '3'}/lecture1.pdf`);
        if (id === '503') return redirect('https://evil.example/steal'); // not an allowed host: skipped
        if (id === '504') return redirect('https://moodle.uni.example/2026/pluginfile.php/79/mod_resource/content/1/rec.mp4');
      }
      if (p === '/mod/folder/view.php') {
        return html(`<a href="https://moodle.uni.example/2026/pluginfile.php/78/mod_folder/content/0/ex1.pdf?forcedownload=1">ex1.pdf</a>
          <a href="https://moodle.uni.example/2026/pluginfile.php/78/mod_folder/content/0/week%202/%D7%AA%D7%A8%D7%92%D7%99%D7%9C.pdf?forcedownload=1">תרגיל.pdf</a>`);
      }
      if (p.startsWith('/pluginfile.php/')) {
        if (p.endsWith('rec.mp4')) return new Response('x', { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(30 * 1024 * 1024) } });
        const name = decodeURIComponent(p.split('/').pop()!);
        return new Response(`PDF:${name}:${opts.revision ?? '3'}`, { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } });
      }
      return new Response('not found', { status: 404 });
    }
    if (u.host === 'idp.uni.example') {
      if (method === 'GET') return loginForm();
      const body = new URLSearchParams(String(init.body));
      if (body.get('Ecom_User_ID') !== 'shilly' || body.get('Ecom_Password') !== PASSWORD || body.get('option') !== 'credential') {
        return loginForm('<p class="error">Login failed</p>');
      }
      if (opts.mfa) return html('<form method="post"><p>Enter the verification code we sent by SMS</p><input name="otp" type="text"></form>');
      return html(`<body onload="document.forms[0].submit()"><form method="post" action="https://moodle.uni.example/2026/auth/saml2/sp/saml2-acs.php/moodle">
        <input type="hidden" name="SAMLResponse" value="PHNhbWw+"><input type="hidden" name="RelayState" value="https://moodle.uni.example/2026/"></form>`);
    }
    if (u.host === 'oauth2.googleapis.com') {
      const b = new URLSearchParams(String(init.body));
      if (b.get('grant_type') === 'authorization_code') return Response.json(b.get('code') === 'good' ? { refresh_token: 'r-token', access_token: 'a' } : { error: 'invalid_grant' }, { status: b.get('code') === 'good' ? 200 : 400 });
      return Response.json({ access_token: 'acc' });
    }
    if (u.host === 'www.googleapis.com') {
      if (new Headers(init.headers).get('authorization') !== 'Bearer acc') return new Response('', { status: 401 });
      if (u.pathname === '/drive/v3/files' && method === 'GET') return Response.json({ files: [] });
      if (u.pathname === '/drive/v3/files' && method === 'POST') {
        const m = JSON.parse(String(init.body));
        drive.folders.push(m);
        return Response.json({ id: `folder-${drive.folders.length}` });
      }
      if (u.pathname.startsWith('/upload/drive/v3/files')) {
        const text = new TextDecoder().decode(init.body as Uint8Array);
        drive.uploads.push({ method, path: u.pathname, meta: JSON.parse(/\r\n\r\n(\{.*?\})\r\n/.exec(text)![1]!), body: text });
        return Response.json({ id: `file-${drive.uploads.length}` });
      }
    }
    throw new Error(`unexpected request to ${u.host}`);
  }) as unknown as typeof fetch;
  const drive = { folders: [] as any[], uploads: [] as any[] };
  return { fetchFn, log, drive };
}

function memoryBucket(): FileStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(k, v) { objects.set(k, v); },
    async get(k) { const v = objects.get(k); return v ? { body: new Response(v).body!, size: v.byteLength } : null; },
    async delete(k) { objects.delete(k); },
  };
}

// ---------------------------------------------------------------- setup
let db: TestDb;
let alice: User;
let bob: User;
let ring: KeyRing;
let uni: ReturnType<typeof fakeUniversity>;
let bucket: ReturnType<typeof memoryBucket>;
const cfg = (): MoodleConfig => ({ allowedHosts: HOSTS, fetchFn: uni.fetchFn, files: bucket, google: { clientId: 'cid', clientSecret: 'csecret', fetchFn: uni.fetchFn } });

function client(user: User, now = NOW) {
  const ctx: ApiContext = { db, user, now: () => now, ring, icalAllowedHosts: [], moodle: cfg() };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`https://app.example${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const ct = r.headers.get('content-type') ?? '';
    const text = await r.text();
    return { status: r.status, headers: r.headers, text, body: (ct.includes('json') && text ? JSON.parse(text) : null) as any };
  };
}

beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, 'Asia/Jerusalem', NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, 'Asia/Jerusalem', NOW);
  ring = (await loadKeyRing(btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))))!;
  uni = fakeUniversity();
  bucket = memoryBucket();
});

const connect = (files_to = 'app') => client(alice)('POST', '/api/moodle', { site_url: `${SITE}login/index.php`, username: 'shilly', password: PASSWORD, files_to });
const sync = async (opts: FakeOpts = {}, at = NOW) => {
  if (Object.keys(opts).length) { const f = fakeUniversity(opts); uni.fetchFn = f.fetchFn; uni.log.length = 0; (uni as any).log = f.log; uni.drive = f.drive; }
  return syncMoodleAccount(db, ring, (await getAccountRow(db, alice.id))!, new Date(at), cfg());
};

describe('Moodle account', () => {
  it('stores the password only sealed, and never returns it', async () => {
    const r = await connect();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ site_url: SITE, username: 'shilly', files_to: 'app', enabled: 1 });
    expect(JSON.stringify(r.body)).not.toMatch(/s3cret|secret_enc/);
    const row = await db.prepare('SELECT * FROM moodle_accounts').first<Record<string, string>>();
    expect(JSON.stringify(row)).not.toContain('s3cret');
    const got = (await client(alice)('GET', '/api/moodle')).body;
    expect(got).toMatchObject({ available: true, files_available: true, account: { username: 'shilly' }, drive: { available: true, connected: false } });
    expect(JSON.stringify(got)).not.toMatch(/s3cret|secret_enc/);
    expect((await client(bob)('GET', '/api/moodle')).body.account).toBeNull();
    // A sealed password copied to another user's row does not open.
    await client(bob)('POST', '/api/moodle', { site_url: SITE, username: 'bob', password: 'x' });
    await db.prepare('UPDATE moodle_accounts SET secret_enc = (SELECT secret_enc FROM moodle_accounts WHERE user_id = ?) WHERE user_id = ?').bind(alice.id, bob.id).run();
    const stolen = await syncMoodleAccount(db, ring, (await getAccountRow(db, bob.id))!, new Date(NOW), cfg());
    expect(stolen).toEqual({ ok: false, error: 'secret_unreadable' });
  });

  it('only accepts allowed Moodle hosts', async () => {
    const api = client(alice);
    expect((await api('POST', '/api/moodle', { site_url: 'https://evil.example/', username: 'a', password: 'b' })).status).toBe(400);
    expect((await api('POST', '/api/moodle', { site_url: 'http://moodle.uni.example/2026/', username: 'a', password: 'b' })).status).toBe(400);
    expect((await api('POST', '/api/moodle', { site_url: SITE, username: 'a', password: '' })).status).toBe(400);
    expect((await api('POST', '/api/moodle', { site_url: SITE, username: 'a', password: 'b', files_to: 'email' })).status).toBe(400);
  });
});

describe('Moodle sign-in', () => {
  it('logs in through the university page and the SAML hand-back', async () => {
    const s = await moodleLogin(new URL(SITE), 'shilly', PASSWORD, new MoodleBrowser(HOSTS, uni.fetchFn));
    expect(s.sesskey).toBe('Sk3y12345');
    expect(uni.log).toEqual([
      'GET moodle.uni.example/2026/login/index.php', 'GET idp.uni.example/nidp/saml2/sso',
      'POST idp.uni.example/nidp/saml2/sso', 'POST moodle.uni.example/2026/auth/saml2/sp/saml2-acs.php/moodle',
      'GET moodle.uni.example/2026/my/',
    ]);
  });

  it('reports a wrong password and a code request plainly', async () => {
    await expect(moodleLogin(new URL(SITE), 'shilly', 'wrong', new MoodleBrowser(HOSTS, uni.fetchFn))).rejects.toThrow('moodle_login_failed');
    const mfa = fakeUniversity({ mfa: true });
    await expect(moodleLogin(new URL(SITE), 'shilly', PASSWORD, new MoodleBrowser(HOSTS, mfa.fetchFn))).rejects.toThrow('moodle_mfa_required');
    // A login host that is not allowed is never contacted.
    await expect(moodleLogin(new URL(SITE), 'shilly', PASSWORD, new MoodleBrowser(['moodle.uni.example'], uni.fetchFn))).rejects.toThrow('feed_host_not_allowed');
    expect(uni.log.filter((l) => l.startsWith('POST idp')).length).toBe(1); // the wrong-password attempt only
  });

  it('stores the failure code on the account', async () => {
    await client(alice)('POST', '/api/moodle', { site_url: SITE, username: 'shilly', password: 'wrong' });
    expect(await sync()).toEqual({ ok: false, error: 'moodle_login_failed' });
    expect((await client(alice)('GET', '/api/moodle')).body.account).toMatchObject({ last_status: 'error', last_error: 'moodle_login_failed' });
  });
});

describe('Moodle sync', () => {
  it('imports every course, the deadlines and the files, and downloads a file again only when it changes', async () => {
    await connect('app');
    const r = await sync();
    expect(r).toEqual({ ok: true, files: { downloaded: 3, pending: 0 } });

    const courses = (await db.prepare('SELECT name, code FROM courses WHERE user_id = ? ORDER BY name').bind(alice.id).all()).results;
    expect(courses).toEqual([{ name: 'Genetics', code: 'GEN-101' }, { name: 'Statistics', code: 'STAT-2' }]); // Statistics has no files or deadlines of its own here
    const tasks = (await db.prepare('SELECT title, type, due_at, source FROM tasks WHERE user_id = ? ORDER BY due_at').bind(alice.id).all()).results;
    expect(tasks).toEqual([
      { title: 'Lab report 3', type: 'assignment', due_at: '2026-12-17T10:00:00.000Z', source: 'moodle' },
      { title: 'Quiz 4', type: 'quiz', due_at: '2026-12-18T10:00:00.000Z', source: 'moodle' },
      { title: 'Final exam (מבחן מסכם)', type: 'exam_prep', due_at: '2027-01-21T08:00:00.000Z', source: 'moodle' },
    ]);

    const files = (await client(alice)('GET', '/api/files')).body;
    expect(files.map((f: any) => [f.course_name, f.folder, f.name, f.status, f.in_app, f.is_new])).toEqual([
      ['Genetics', null, 'lecture1.pdf', 'ready', true, true],
      ['Genetics', 'Exercises', 'ex1.pdf', 'ready', true, true],
      ['Genetics', 'Exercises', 'תרגיל.pdf', 'ready', true, true],
    ]);
    expect(uni.log.some((l) => l.includes('evil'))).toBe(false);
    expect(bucket.objects.size).toBe(3);

    // Download: an attachment, never rendered; marks it seen; other users get 404.
    const lecture = files[0];
    const dl = await client(alice)('GET', `/api/files/${lecture.id}/download`);
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('PDF:lecture1.pdf:3');
    expect(dl.headers.get('content-type')).toBe('application/octet-stream');
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment; filename="lecture1.pdf"/);
    expect((await client(bob)('GET', `/api/files/${lecture.id}/download`)).status).toBe(404);
    expect((await client(alice)('GET', '/api/files')).body[0].is_new).toBe(false);

    // Nothing changed: nothing downloaded again.
    uni.log.length = 0;
    expect(await sync({}, '2026-12-10T11:00:00.000Z')).toMatchObject({ ok: true, files: { downloaded: 0 } });
    expect(uni.log.filter((l) => l.includes('pluginfile'))).toEqual([]);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM tasks').first<{ n: number }>())!.n).toBe(3); // no duplicates

    // The teacher replaced the slides: only that file comes again, and it is "new" again.
    expect(await sync({ revision: '4' }, '2026-12-10T14:00:00.000Z')).toMatchObject({ ok: true, files: { downloaded: 1 } });
    const after = (await client(alice)('GET', '/api/files')).body;
    expect(after[0]).toMatchObject({ name: 'lecture1.pdf', is_new: true });
    expect(new TextDecoder().decode(bucket.objects.get(`files/${alice.id}/${lecture.id}`))).toBe('PDF:lecture1.pdf:4');
  });

  it('skips files over the size limit and keeps a link-free record of them', async () => {
    await connect('app');
    expect(await sync({ bigFile: true })).toMatchObject({ ok: true, files: { downloaded: 3 } });
    const big = (await client(alice)('GET', '/api/files')).body.find((f: any) => f.name === 'rec.mp4');
    expect(big).toMatchObject({ status: 'too_large', in_app: false });
  });

  it('sends files to Google Drive, in a folder per course, after a one-time consent', async () => {
    await connect('drive');
    const api = client(alice);
    // Consent: the state is single-use and bound to this user.
    const start = (await api('POST', '/api/drive/connect', {})).body;
    const url = new URL(start.url);
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example/api/drive/callback');
    const state = url.searchParams.get('state')!;
    expect((await client(bob)('GET', `/api/drive/callback?state=${state}&code=good`)).headers.get('location')).toBe('/#/settings?drive=failed');
    expect((await api('GET', `/api/drive/callback?state=${state}&code=good`)).headers.get('location')).toBe('/#/settings?drive=ok');
    expect((await api('GET', `/api/drive/callback?state=${state}&code=good`)).headers.get('location')).toBe('/#/settings?drive=failed'); // used once
    expect((await api('GET', '/api/moodle')).body.drive).toMatchObject({ connected: true });
    const tok = await db.prepare('SELECT secret_enc FROM drive_connections WHERE user_id = ?').bind(alice.id).first<{ secret_enc: string }>();
    expect(tok!.secret_enc).not.toContain('r-token');

    expect(await sync()).toMatchObject({ ok: true, files: { downloaded: 3 } });
    expect(uni.drive.folders.map((f) => f.name)).toEqual(['Academic OS', 'Genetics']);
    expect(uni.drive.uploads.map((u) => u.meta)).toEqual([
      { name: 'lecture1.pdf', parents: ['folder-2'] }, { name: 'ex1.pdf', parents: ['folder-2'] }, { name: 'תרגיל.pdf', parents: ['folder-2'] },
    ]);
    expect(bucket.objects.size).toBe(0); // Drive only: nothing kept in the app
    const files = (await api('GET', '/api/files')).body;
    expect(files.every((f: any) => f.in_drive && !f.in_app)).toBe(true);

    // A replaced file updates the same Drive file instead of adding a copy.
    await sync({ revision: '4' }, '2026-12-10T14:00:00.000Z');
    expect(uni.drive.uploads.at(-1)).toMatchObject({ method: 'PATCH', path: '/upload/drive/v3/files/file-1' });
  });
});

describe('cookie jar', () => {
  it('keeps cookies to their host and path, and refuses foreign domains', () => {
    const jar = new CookieJar();
    const u = new URL('https://moodle.uni.example/2026/x');
    jar.store(u, new Response(null, { headers: [['set-cookie', 'A=1; Path=/2026/'], ['set-cookie', 'B=2; Domain=evil.example'], ['set-cookie', 'C=3; Domain=uni.example']] }));
    expect(jar.header(new URL('https://moodle.uni.example/2026/y'))).toBe('A=1; C=3');
    expect(jar.header(new URL('https://moodle.uni.example/2025/y'))).toBe('C=3');
    expect(jar.header(new URL('https://idp.uni.example/'))).toBe('C=3');
    expect(jar.header(new URL('https://evil.example/'))).toBeNull();
  });
});
