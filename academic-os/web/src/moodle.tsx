import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type CourseFile, type FilesTo, type MoodleState } from './api';
import { fmtDateTime } from './format';
import type { AppCtx } from './main';

const ERRORS: Record<string, string> = {
  moodle_login_failed: 'The login refused the username or password. Check them and save again.',
  moodle_mfa_required: 'The login asked for a code (SMS or app). The app cannot type that in by itself, so automatic sign-in will not work for this account.',
  moodle_unexpected_page: 'The login page looked different from what the app expects. Nothing was changed; the sign-in needs a fix on our side.',
  feed_unreachable: 'Moodle did not answer. The app will try again later.',
  feed_host_not_allowed: 'The login sent the app to a site it is not allowed to use.',
  feed_http_status: 'Moodle answered with an error. The app will try again later.',
  secret_unreadable: 'The saved password cannot be read any more. Enter it again.',
  sync_too_soon: 'Synced a few minutes ago. Try again in 5 minutes.',
  sync_in_progress: 'A sync is already running.',
  import_failed: 'The sync failed. The app will try again later.',
};
export const moodleError = (code: string | null | undefined) => (code ? ERRORS[code] ?? 'The sync failed. The app will try again later.' : null);

const DEST: [FilesTo, string][] = [['app', 'In the app (Files page)'], ['drive', 'Google Drive'], ['both', 'Both'], ['none', 'Don’t bring files']];

/** Settings → Moodle: sign in once; courses, deadlines and files then follow by themselves. */
export function MoodleCard({ ctx }: { ctx: AppCtx }) {
  const [s, setS] = useState<MoodleState | null>(null);
  const [site, setSite] = useState('');
  const [user, setUser] = useState('');
  const [pw, setPw] = useState('');
  const [dest, setDest] = useState<FilesTo>('app');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.moodle().then((m) => { setS(m); setSite((v) => v || m.default_site || ''); }).catch(ctx.reportError);
  useEffect(() => { load(); }, [ctx.version]);
  useEffect(() => {
    const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
    const d = q.get('drive');
    if (d) setMsg(d === 'ok' ? 'Google Drive is connected. New files go to the “Academic OS” folder.' : d === 'cancelled' ? 'Google Drive was not connected.' : 'Google Drive could not be connected. Try again.');
  }, []);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); await load(); ctx.refresh(); } catch (e) { if (e instanceof ApiError && e.status < 500) setMsg(e.message); else ctx.reportError(e); } finally { setBusy(false); }
  };
  const syncNow = () => run(async () => {
    const r = await api.syncMoodle();
    setMsg(r.ok ? `Synced.${r.files ? ` ${r.files.downloaded} new file${r.files.downloaded === 1 ? '' : 's'}${r.files.pending ? `, ${r.files.pending} more on the next sync` : ''}.` : ''}` : moodleError(r.error));
  });
  if (!s) return null;
  const a = s.account;
  return (
    <section class="card moodle">
      <h3>Moodle</h3>
      {!s.available && <p class="note">Not available: Moodle sign-in is not set up on this server.</p>}
      {s.available && !a && (
        <form class="stack-form" onSubmit={(e) => { e.preventDefault(); run(async () => {
          await api.connectMoodle({ site_url: site, username: user, password: pw, files_to: dest });
          setPw('');
          const r = await api.syncMoodle();
          setMsg(r.ok ? 'Connected. Your courses and deadlines are in; files keep arriving in the background.' : moodleError(r.error));
        }); }}>
          <p class="muted small">Sign in once. The app then brings your courses, deadlines and course files, and keeps them up to date every few hours.</p>
          <label class="stack">Moodle site<input type="url" required value={site} onInput={(e) => setSite((e.target as HTMLInputElement).value)} placeholder="https://moodle.example.edu/2026/" /></label>
          <label class="stack">Username<input required autocomplete="username" value={user} onInput={(e) => setUser((e.target as HTMLInputElement).value)} /></label>
          <label class="stack">Password<input required type="password" autocomplete="current-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} /></label>
          <label class="stack">Course files go to
            <select value={dest} onChange={(e) => setDest((e.target as HTMLSelectElement).value as FilesTo)}>{DEST.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </label>
          <p class="muted small">Your password is stored encrypted and only ever sent to your university’s login page. It is never shown again. Often this is your whole university account, not only Moodle.</p>
          <div class="actions"><button class="primary" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Connect Moodle'}</button></div>
        </form>
      )}
      {a && (
        <div class="stack-form">
          <p><strong dir="auto">{a.username}</strong> <span class="muted small">· {new URL(a.site_url).host}{new URL(a.site_url).pathname}</span></p>
          <p class="small">
            {a.last_synced_at ? <>Last sync {fmtDateTime(a.last_synced_at)}: {a.last_status === 'ok' ? <span class="ok">OK</span> : <span class="error">{moodleError(a.last_error)}</span>}</> : 'Not synced yet.'}
          </p>
          <label class="stack">Course files go to
            <select value={a.files_to} onChange={(e) => run(async () => { await api.updateMoodle(a.version, { files_to: (e.target as HTMLSelectElement).value as FilesTo }); })}>
              {DEST.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          {(a.files_to === 'drive' || a.files_to === 'both') && (
            <div class="drive">
              {!s.drive.available ? <p class="note">Google Drive is not set up on this server yet.</p>
                : s.drive.connected ? (
                  <p class="small">Google Drive connected{s.drive.last_error ? <span class="error"> · last upload failed, retrying</span> : ''}. Files go to <strong>Academic OS / course name</strong>; on an iPad they show in the Files app under Google Drive.
                    {' '}<button class="small" onClick={() => run(async () => { await api.disconnectDrive(); })}>Disconnect Drive</button></p>
                ) : (
                  <p class="small">Connect Google Drive once to receive files there. The app can only see the files it puts there.
                    {' '}<button class="small primary" disabled={busy} onClick={() => run(async () => { location.href = (await api.connectDrive()).url; })}>Connect Google Drive</button></p>
                )}
            </div>
          )}
          <div class="actions">
            <button disabled={busy} onClick={syncNow}>{busy ? 'Syncing…' : 'Sync now'}</button>
            <UpdatePassword version={a.version} onDone={() => run(async () => undefined)} />
            <button class="danger" onClick={() => { if (confirm('Disconnect Moodle and delete the saved password? Imported courses, tasks and files stay.')) run(async () => { await api.disconnectMoodle(); }); }}>Disconnect</button>
          </div>
        </div>
      )}
      {msg && <p class="note" role="status">{msg}</p>}
    </section>
  );
}

function UpdatePassword({ version, onDone }: { version: number; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState('');
  if (!open) return <button onClick={() => setOpen(true)}>Change password</button>;
  return (
    <form class="inline-form" onSubmit={(e) => { e.preventDefault(); api.updateMoodle(version, { password: pw }).then(() => { setPw(''); setOpen(false); onDone(); }).catch(() => onDone()); }}>
      <input type="password" required autocomplete="current-password" value={pw} placeholder="New password" onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
      <button type="submit" class="primary">Save</button>
      <button type="button" onClick={() => setOpen(false)}>Cancel</button>
    </form>
  );
}

const size = (b: number | null) => (b === null ? '' : b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

/** Files from Moodle, by course; new ones marked until downloaded. */
export function FilesView({ ctx }: { ctx: AppCtx }) {
  const [files, setFiles] = useState<CourseFile[] | null>(null);
  useEffect(() => { api.files().then(setFiles).catch(ctx.reportError); }, [ctx.version]);
  if (!files) return <p class="muted">Loading…</p>;
  if (!files.length) return <p class="muted">No course files yet. Connect Moodle in <a href="#/settings">Settings</a>; files arrive after the first sync.</p>;
  const groups = new Map<string, CourseFile[]>();
  for (const f of files) {
    const k = f.course_name ?? 'Other';
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(f);
  }
  const fresh = files.filter((f) => f.is_new).length;
  return (
    <section class="files">
      <p class="muted small">{files.length} files{fresh ? ` · ${fresh} new` : ''}. Tap a file to download it; on an iPad choose “Save to Files” or open it in your notes app.</p>
      {[...groups].map(([course, list]) => (
        <section key={course} class="card">
          <h3 dir="auto">{course}</h3>
          <ul class="plain file-list">
            {list.map((f) => (
              <li key={f.id} class={f.is_new ? 'new' : ''}>
                <div class="grow">
                  {f.in_app
                    ? <a href={`/api/files/${f.id}/download`} download onClick={() => setTimeout(() => setFiles((x) => x && x.map((y) => (y.id === f.id ? { ...y, is_new: false } : y))), 300)} dir="auto">{f.name}</a>
                    : <span dir="auto">{f.name}</span>}
                  {f.is_new && <span class="badge new-badge">new</span>}
                  <div class="muted small" dir="auto">{f.folder ? `${f.folder} · ` : ''}{size(f.size)}{f.in_drive ? ' · in Google Drive' : ''}
                    {f.status === 'too_large' ? ' · too large to copy, open it in Moodle' : f.status === 'error' ? ' · copy failed, retrying' : f.status === 'pending' ? ' · arriving soon' : ''}</div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
