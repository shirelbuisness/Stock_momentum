import { useEffect, useRef, useState } from 'preact/hooks';
import { TASK_TYPES, type Task, type TaskType } from '../../src/domain/types';
import { api, ApiError, type TaskDetail } from './api';
import { fmtDateTime, fromLocalInput, minutes, PRIORITY_LABEL, toLocalInput, TYPE_LABEL } from './format';
import type { AppCtx } from './main';
import { TaskTopics } from './topics';

interface Form {
  title: string; description: string; course_id: string; type: TaskType; estimated_minutes: string;
  due_at: string; priority: number; url: string; notes: string;
}
const emptyForm: Form = { title: '', description: '', course_id: '', type: 'study', estimated_minutes: '', due_at: '', priority: 2, url: '', notes: '' };
const FIELD_LABEL: Partial<Record<keyof Form, string>> = {
  title: 'title', description: 'description', course_id: 'course', type: 'type', estimated_minutes: 'estimate',
  due_at: 'deadline', priority: 'priority', url: 'link', notes: 'notes',
};
/** Fields the user actually changed since the version they opened (the basis for a safe re-apply). */
const changedFields = (form: Form, base: Form): (keyof Form)[] =>
  (Object.keys(form) as (keyof Form)[]).filter((k) => form[k] !== base[k]);
const formBody = (f: Form, keys?: (keyof Form)[]) => {
  const full = {
    title: f.title, description: f.description || null, course_id: f.course_id || null, type: f.type,
    estimated_minutes: f.estimated_minutes ? Number(f.estimated_minutes) : null,
    due_at: fromLocalInput(f.due_at), priority: f.priority, url: f.url || null, notes: f.notes || null,
  };
  return keys ? Object.fromEntries(keys.map((k) => [k, full[k as keyof typeof full]])) : full;
};
const toForm = (t: Task): Form => ({
  title: t.title, description: t.description ?? '', course_id: t.course_id ?? '', type: t.type,
  estimated_minutes: t.estimated_minutes ? String(t.estimated_minutes) : '', due_at: toLocalInput(t.due_at),
  priority: t.priority, url: t.url ?? '', notes: t.notes ?? '',
});

export function TaskPanel({ ctx, id, onClose, onCreated }: { ctx: AppCtx; id: string; onClose: () => void; onCreated: (id: string) => void }) {
  const isNew = id === 'new';
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [form, setForm] = useState<Form>(emptyForm);
  const [err, setErr] = useState<{ msg: string; field?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // `base` is the content as it was when this form was loaded: the reference for "what did I change".
  const [base, setBase] = useState<Form>(emptyForm);
  // Set when a save was refused because the task changed elsewhere. `detail` then holds the
  // latest version, but `form` keeps the user's edits until they choose what to do with them.
  const [conflict, setConflict] = useState<(keyof Form)[] | null>(null);

  const load = () => api.task(id).then((d) => {
    setDetail(d); setForm(toForm(d.task)); setBase(toForm(d.task)); setConflict(null);
  }).catch(ctx.reportError);
  useEffect(() => { if (!isNew) load(); else { setDetail(null); setForm(emptyForm); setBase(emptyForm); } }, [id]);
  const panelRef = useRef<HTMLElement>(null);
  // Modal dialog behaviour: focus moves in, Tab stays inside, Escape closes, focus returns.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    // Initial focus goes to the first field of the form (not the header's Close button).
    (panel?.querySelector<HTMLElement>('form input, form select, form textarea') ?? panel)?.focus();
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return; }
      if (e.key !== 'Tab' || !panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, select, textarea')]
        .filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    addEventListener('keydown', k);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; // no background scrolling behind the dialog on touch devices
    return () => {
      removeEventListener('keydown', k);
      document.body.style.overflow = prevOverflow;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const set = <K extends keyof Form>(k: K) => (e: Event) =>
    setForm({ ...form, [k]: k === 'priority' ? Number((e.target as HTMLInputElement).value) : (e.target as HTMLInputElement).value });

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) {
      setErr(e instanceof ApiError ? { msg: e.message, field: e.field } : { msg: String(e) });
    } finally { setBusy(false); }
  };

  const openConflict = async () => {
    // Fetch the newer version without touching the user's edits.
    const latest = await api.task(id);
    setDetail(latest);
    setConflict(changedFields(form, base));
  };

  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      if (isNew) { const t = await api.createTask(formBody(form)); ctx.refresh(); onCreated(t.id); }
      else { await api.updateTask(id, detail!.task.version, formBody(form)); await load(); ctx.refresh(); }
    } catch (x) {
      if (x instanceof ApiError && x.status === 409 && !isNew) await openConflict();
      else setErr(x instanceof ApiError ? { msg: x.message, field: x.field } : { msg: String(x) });
    } finally { setBusy(false); }
  };

  /** Re-applies only the fields the user changed, on top of the newer version. Others keep the newer values. */
  const applyMine = async () => {
    const keys = conflict ?? [];
    if (!keys.length) { discardMine(); return; }
    setBusy(true); setErr(null);
    try {
      await api.updateTask(id, detail!.task.version, formBody(form, keys));
      await load(); ctx.refresh();
    } catch (x) {
      if (x instanceof ApiError && x.status === 409) await openConflict();
      else setErr(x instanceof ApiError ? { msg: x.message, field: x.field } : { msg: String(x) });
    } finally { setBusy(false); }
  };

  /** Deliberate: replaces the edits with the newer version. Nothing is sent to the server. */
  const discardMine = () => {
    if (!detail) return;
    setForm(toForm(detail.task)); setBase(toForm(detail.task)); setConflict(null);
  };

  const t = detail?.task;
  const fieldErr = (f: string) => err?.field === f ? 'invalid' : '';

  return (
    <div class="overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside class="panel" role="dialog" aria-modal="true" aria-label={isNew ? 'New task' : 'Edit task'} ref={panelRef} tabIndex={-1}>
        <div class="panel-head">
          <h2>{isNew ? 'New task' : 'Task'}</h2>
          <button class="link" onClick={onClose}>Close ✕</button>
        </div>
        {t?.source === 'moodle' && (
          <p class="note">Imported from a learning platform. Title, type, deadline, link and course follow the platform unless you change them here; your status, estimate, priority, notes and sessions are never overwritten.</p>
        )}
        {conflict && (
          <div class="note conflict" role="alert">
            <p><strong>This task was changed on another device</strong> while you were editing. Your unsaved edits are still here.</p>
            <p class="small">{conflict.length
              ? <>Your changes: {conflict.map((k) => FIELD_LABEL[k] ?? k).join(', ')}. Applying them keeps every other field at its newer value; for a field you also changed on the other device, your value is used.</>
              : <>You have no unsaved changes. Showing the latest version.</>}</p>
            <div class="actions">
              <button class="primary" type="button" disabled={busy} onClick={applyMine}>{conflict.length ? 'Apply my changes to the latest version' : 'Show latest'}</button>
              {conflict.length > 0 && <button type="button" disabled={busy} onClick={discardMine}>Discard my changes and show the latest</button>}
            </div>
          </div>
        )}
        <form onSubmit={save} class="form">
          <label class="full">Title<input class={fieldErr('title')} dir="auto" value={form.title} onInput={set('title')} required maxLength={300} /></label>
          <label>Course
            <select value={form.course_id} onChange={set('course_id')}>
              <option value="">— none —</option>
              {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label>Type
            <select value={form.type} onChange={set('type')}>{TASK_TYPES.map((x) => <option key={x} value={x}>{TYPE_LABEL[x]}</option>)}</select>
          </label>
          <label>Estimated minutes<input class={fieldErr('estimated_minutes')} type="number" min={5} step={5} value={form.estimated_minutes} onInput={set('estimated_minutes')} placeholder="e.g. 90" /></label>
          <label>Deadline (optional)<input class={fieldErr('due_at')} type="datetime-local" value={form.due_at} onInput={set('due_at')} /></label>
          <label>Priority
            <select value={form.priority} onChange={set('priority')}>{[1, 2, 3, 4].map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</select>
          </label>
          <label>Link (optional)<input class={fieldErr('url')} type="url" value={form.url} onInput={set('url')} placeholder="https://…" /></label>
          <label class="full">Description<textarea rows={2} dir="auto" value={form.description} onInput={set('description')} /></label>
          <label class="full">Notes<textarea rows={3} dir="auto" value={form.notes} onInput={set('notes')} /></label>
          {err && <p class="error full">{err.msg}</p>}
          <div class="actions full">
            <button class="primary" type="submit" disabled={busy || !!conflict}>{isNew ? 'Create' : 'Save'}</button>
            {t && (
              <>
                <button type="button" disabled={busy} onClick={() => run(async () => { await api.updateTask(id, t.version, { status: t.status === 'done' ? 'todo' : 'done' }); await load(); ctx.refresh(); })}>
                  {t.status === 'done' ? 'Reopen' : 'Mark complete'}
                </button>
                {t.url && <a class="button" href={t.url} target="_blank" rel="noopener noreferrer">Open link ↗</a>}
                <button type="button" class="danger" disabled={busy} onClick={() => {
                  if (confirm(`Delete “${t.title}” and its sessions?`)) run(async () => { await api.deleteTask(id); onClose(); });
                }}>Delete</button>
              </>
            )}
          </div>
        </form>
        {detail && <TaskTopics ctx={ctx} task={detail.task} reload={load} />}
        {detail && <Sessions ctx={ctx} detail={detail} reload={load} run={run} />}
        {detail && <Files detail={detail} reload={load} run={run} />}
        {t && <p class="muted small">Status: {t.status}{t.completed_at ? ` · completed ${fmtDateTime(t.completed_at)}` : ''} · created {fmtDateTime(t.created_at)} · updated {fmtDateTime(t.updated_at)}</p>}
      </aside>
    </div>
  );
}

type Run = (fn: () => Promise<unknown>) => void;

function Sessions({ ctx, detail, reload, run }: { ctx: AppCtx; detail: TaskDetail; reload: () => Promise<void>; run: Run }) {
  const p = detail.progress;
  const defaultStart = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0); return toLocalInput(d.toISOString()); };
  const [start, setStart] = useState(defaultStart());
  const [len, setLen] = useState('60');
  const [splitEvery, setSplitEvery] = useState('1');
  const after = async () => { await reload(); ctx.refresh(); };
  const id = detail.task.id;
  return (
    <section class="sub">
      <h3>Study sessions</h3>
      <p class="muted small">
        Done {minutes(p.done)} · remaining {minutes(p.remaining)} of {minutes(p.estimated)} · planned ahead {minutes(p.scheduled)}
        {p.unscheduled !== null && ` · unscheduled ${minutes(p.unscheduled)}`}
      </p>
      <ul class="plain sessions">
        {detail.sessions.map((s) => (
          <li key={s.id} class={s.status}>
            <input type="datetime-local" value={toLocalInput(s.start_at)} aria-label="Start"
              onChange={(e) => { const v = fromLocalInput((e.target as HTMLInputElement).value); if (v) run(async () => { await api.updateSession(s.id, s.version, { start_at: v }); await after(); }); }} />
            <input type="number" min={5} step={5} class="narrow" aria-label="Minutes" value={Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60000)}
              onChange={(e) => run(async () => { await api.updateSession(s.id, s.version, { minutes: Number((e.target as HTMLInputElement).value) }); await after(); })} />
            <span class="muted small">min · {s.status}{s.actual_minutes !== null ? ` (${s.actual_minutes}m actual)` : ''}</span>
            {s.status !== 'done' && <button class="small" onClick={() => {
              const a = prompt('Actual minutes spent (leave empty to use the planned length)');
              if (a === null) return;
              run(async () => { await api.updateSession(s.id, s.version, { status: 'done', actual_minutes: a ? Number(a) : null }); await after(); });
            }}>Done</button>}
            {s.status === 'planned' && <button class="small" onClick={() => run(async () => { await api.updateSession(s.id, s.version, { status: 'skipped' }); await after(); })}>Skip</button>}
            {s.status !== 'planned' && <button class="small" onClick={() => run(async () => { await api.updateSession(s.id, s.version, { status: 'planned', actual_minutes: null }); await after(); })}>Undo</button>}
            <button class="small danger" onClick={() => run(async () => { await api.deleteSession(s.id); await after(); })}>✕</button>
          </li>
        ))}
      </ul>
      <div class="inline-form">
        <input type="datetime-local" value={start} onInput={(e) => setStart((e.target as HTMLInputElement).value)} aria-label="Session start" />
        <input type="number" class="narrow" min={5} step={5} value={len} onInput={(e) => setLen((e.target as HTMLInputElement).value)} aria-label="Minutes" />
        <span class="muted small">min</span>
        <button onClick={() => run(async () => { await api.addSession(id, { start_at: fromLocalInput(start)!, minutes: Number(len) }); await after(); })}>Add session</button>
      </div>
      {p.unscheduled ? (
        <div class="inline-form">
          <span class="small">Plan the {minutes(p.unscheduled)} left as {len}-min sessions every</span>
          <input type="number" class="narrow" min={1} max={30} value={splitEvery} onInput={(e) => setSplitEvery((e.target as HTMLInputElement).value)} aria-label="Every N days" />
          <span class="small">day(s), from the start above</span>
          <button onClick={() => run(async () => {
            await api.split(id, { first_start: fromLocalInput(start)!, chunk_minutes: Math.max(15, Number(len)), every_days: Number(splitEvery) });
            await after();
          })}>Split</button>
        </div>
      ) : null}
    </section>
  );
}

function Files({ detail, reload, run }: { detail: TaskDetail; reload: () => Promise<void>; run: Run }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  return (
    <section class="sub">
      <h3>Files & links</h3>
      <ul class="plain">
        {detail.files.map((f) => (
          <li key={f.id}>
            {f.url ? <a href={f.url} target="_blank" rel="noopener noreferrer">{f.name} ↗</a> : f.name}{' '}
            <button class="small danger" onClick={() => run(async () => { await api.deleteFile(f.id); await reload(); })}>✕</button>
          </li>
        ))}
      </ul>
      <div class="inline-form">
        <input placeholder="Name" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <input type="url" placeholder="https://…" value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
        <button onClick={() => run(async () => { await api.addFile(detail.task.id, { name, url }); setName(''); setUrl(''); await reload(); })}>Add link</button>
      </div>
    </section>
  );
}
