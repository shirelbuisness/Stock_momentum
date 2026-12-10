/**
 * Google Drive, for sending course files to the user's own Drive (and so to the Files app
 * on an iPad). OAuth with the drive.file scope only: the app can see and change only the
 * files and folders it created, nothing else in the Drive. Only fixed Google hosts are called.
 */
export interface GoogleConfig { clientId: string; clientSecret: string; fetchFn?: typeof fetch }

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'application/vnd.google-apps.folder';

export class DriveError extends Error {
  constructor(public readonly code: 'drive_auth' | 'drive_failed') { super(code); }
}

export function consentUrl(cfg: GoogleConfig, redirectUri: string, state: string): string {
  const u = new URL(AUTH);
  u.search = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code', scope: DRIVE_SCOPE,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state,
  }).toString();
  return u.toString();
}

async function call(cfg: GoogleConfig, url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try { res = await (cfg.fetchFn ?? fetch)(url, { ...init, signal: AbortSignal.timeout(30_000) }); } catch { throw new DriveError('drive_failed'); }
  if (res.status === 400 || res.status === 401) throw new DriveError('drive_auth');
  if (!res.ok) throw new DriveError('drive_failed');
  return res.json();
}

/** Code from the consent redirect → refresh token (kept sealed; never shown). */
export async function exchangeCode(cfg: GoogleConfig, code: string, redirectUri: string): Promise<string> {
  const d = await call(cfg, TOKEN, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  });
  if (typeof d.refresh_token !== 'string') throw new DriveError('drive_auth');
  return d.refresh_token;
}

export async function accessToken(cfg: GoogleConfig, refreshToken: string): Promise<string> {
  const d = await call(cfg, TOKEN, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'refresh_token' }),
  });
  if (typeof d.access_token !== 'string') throw new DriveError('drive_auth');
  return d.access_token;
}

const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** Finds (or creates) a folder the app made, by name, inside parent (or the Drive root). */
export async function ensureFolder(cfg: GoogleConfig, token: string, name: string, parent: string | null): Promise<string> {
  const query = `name = '${q(name)}' and mimeType = '${FOLDER}' and trashed = false and '${parent ? q(parent) : 'root'}' in parents`;
  const found = await call(cfg, `${FILES}?q=${encodeURIComponent(query)}&fields=files(id)&spaces=drive`, { headers: { authorization: `Bearer ${token}` } });
  if (found.files?.[0]?.id) return found.files[0].id;
  const made = await call(cfg, `${FILES}?fields=id`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }),
  });
  return made.id;
}

/** Uploads a file (or replaces the content of one the app uploaded earlier). Returns its id. */
export async function uploadFile(
  cfg: GoogleConfig, token: string, folderId: string, name: string, mime: string, bytes: Uint8Array, replaceId: string | null,
): Promise<string> {
  const boundary = `aos${crypto.randomUUID().replace(/-/g, '')}`;
  const meta = replaceId ? { name } : { name, parents: [folderId] };
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: ${mime}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  const url = replaceId ? `${UPLOAD}/${encodeURIComponent(replaceId)}?uploadType=multipart&fields=id` : `${UPLOAD}?uploadType=multipart&fields=id`;
  const d = await call(cfg, url, {
    method: replaceId ? 'PATCH' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` }, body,
  });
  return d.id;
}
