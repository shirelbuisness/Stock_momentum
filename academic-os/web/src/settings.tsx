import { useEffect, useState } from 'preact/hooks';
import { TASK_TYPES, type RecurrenceRule, type SyncRun, type TaskType } from '../../src/domain/types';
import { api } from './api';
import { fmtDateTime, todayLocalDate, TYPE_LABEL, WEEKDAYS } from './format';
import type { AppCtx } from './main';
import { CourseDot } from './views';

const PALETTE = ['#4f6bed', '#d9534f', '#2e9d5b', '#e08e0b', '#8a4fd8', '#13a3b5', '#c2407a', '#6b7280'];

export function CoursesView({ ctx }: { ctx: AppCtx }) {
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [color, setColor] = useState(PALETTE[ctx.courses.length % PALETTE.length]!);
  const act = (fn: () => Promise<unknown>) => fn().then(ctx.refresh).catch(ctx.reportError);
  return (
    <section>
      <form class="inline-form" onSubmit={(e) => { e.preventDefault(); act(async () => { await api.createCourse({ name, code: code || null, color, institution: 'TAU' }); setName(''); setCode(''); }); }}>
        <input placeholder="Course name" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required />
        <input placeholder="Course number (optional)" value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
        <input type="color" value={color} onInput={(e) => setColor((e.target as HTMLInputElement).value)} aria-label="Color" />
        <button class="primary" type="submit">Add course</button>
      </form>
      <ul class="plain courses">
        {ctx.courses.map((c) => (
          <li key={c.id}>
            <input type="color" value={c.color} aria-label="Color" onChange={(e) => act(() => api.updateCourse(c.id, { color: (e.target as HTMLInputElement).value }))} />
            <input value={c.name} aria-label="Name" onChange={(e) => act(() => api.updateCourse(c.id, { name: (e.target as HTMLInputElement).value }))} />
            <input value={c.code ?? ''} placeholder="number" aria-label="Course number" onChange={(e) => act(() => api.updateCourse(c.id, { code: (e.target as HTMLInputElement).value || null }))} />
            <button class="small" onClick={() => act(() => api.updateCourse(c.id, { archived: 1 }))}>Archive</button>
            <button class="small danger" onClick={() => { if (confirm(`Delete course “${c.name}”? Its tasks are kept without a course.`)) act(() => api.deleteCourse(c.id)); }}>Delete</button>
          </li>
        ))}
      </ul>
      {ctx.courses.length === 0 && <p class="muted">No courses yet.</p>}
    </section>
  );
}

export function RecurringView({ ctx }: { ctx: AppCtx }) {
  const [rules, setRules] = useState<RecurrenceRule[]>([]);
  const [f, setF] = useState({
    title: '', course_id: '', type: 'study' as TaskType, freq: 'weekly' as 'daily' | 'weekly', interval: 1,
    days: [] as number[], start_date: todayLocalDate(), until_date: '', session_time: '18:00', session_minutes: 60, due_offset_days: '',
  });
  useEffect(() => { api.rules().then(setRules).catch(ctx.reportError); }, [ctx.version]);
  const act = (fn: () => Promise<unknown>) => fn().then(ctx.refresh).catch(ctx.reportError);
  const upd = (k: keyof typeof f) => (e: Event) => {
    const el = e.target as HTMLInputElement;
    setF({ ...f, [k]: el.type === 'number' && k !== 'due_offset_days' ? Number(el.value) : el.value });
  };
  const describe = (r: RecurrenceRule) => {
    const days = r.by_weekday ? r.by_weekday.split(',').map((d) => WEEKDAYS[Number(d)]).join(', ') : '';
    const every = r.interval > 1 ? `every ${r.interval} ${r.freq === 'daily' ? 'days' : 'weeks'}` : r.freq === 'daily' ? 'daily' : 'weekly';
    return `${every}${days ? ` on ${days}` : ''}${r.session_time ? ` at ${r.session_time} for ${r.session_minutes ?? r.estimated_minutes ?? 60} min` : ''} · from ${r.start_date}${r.until_date ? ` until ${r.until_date}` : ''}`;
  };
  return (
    <section>
      <p class="muted small">A recurring rule creates individual tasks (with a planned session when a time is set) for the next 3 weeks, rolling forward automatically. Edit or complete any occurrence on its own; editing the rule regenerates only occurrences you have not touched.</p>
      <form class="form card" onSubmit={(e) => {
        e.preventDefault();
        act(async () => {
          await api.createRule({
            title: f.title, course_id: f.course_id || null, type: f.type, freq: f.freq, interval: f.interval,
            by_weekday: f.freq === 'weekly' && f.days.length ? f.days : null, start_date: f.start_date,
            until_date: f.until_date || null, session_time: f.session_time || null,
            session_minutes: f.session_time ? f.session_minutes : null,
            estimated_minutes: f.session_minutes || null,
            due_offset_days: f.due_offset_days === '' ? null : Number(f.due_offset_days),
          });
          setF({ ...f, title: '' });
        });
      }}>
        <label class="full">Title<input value={f.title} onInput={upd('title')} required placeholder="e.g. Java lecture" /></label>
        <label>Course<select value={f.course_id} onChange={upd('course_id')}><option value="">— none —</option>{ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Type<select value={f.type} onChange={upd('type')}>{TASK_TYPES.map((x) => <option key={x} value={x}>{TYPE_LABEL[x]}</option>)}</select></label>
        <label>Repeats<select value={f.freq} onChange={upd('freq')}><option value="weekly">Weekly</option><option value="daily">Daily</option></select></label>
        <label>Every<input type="number" min={1} max={52} value={f.interval} onInput={upd('interval')} /></label>
        {f.freq === 'weekly' && (
          <fieldset class="full days">
            <legend>On</legend>
            {WEEKDAYS.map((d, i) => (
              <label key={d} class="chip"><input type="checkbox" checked={f.days.includes(i)} onChange={() => setF({ ...f, days: f.days.includes(i) ? f.days.filter((x) => x !== i) : [...f.days, i] })} />{d}</label>
            ))}
          </fieldset>
        )}
        <label>Starts<input type="date" value={f.start_date} onInput={upd('start_date')} required /></label>
        <label>Until (optional)<input type="date" value={f.until_date} onInput={upd('until_date')} /></label>
        <label>Session time (optional)<input type="time" value={f.session_time} onInput={upd('session_time')} /></label>
        <label>Minutes<input type="number" min={5} step={5} value={f.session_minutes} onInput={upd('session_minutes')} /></label>
        <label>Due N days after (optional)<input type="number" min={0} max={60} value={f.due_offset_days} onInput={upd('due_offset_days')} /></label>
        <div class="actions full"><button class="primary" type="submit">Create rule</button></div>
      </form>
      <ul class="plain rules">
        {rules.map((r) => {
          const c = r.course_id ? ctx.courseById.get(r.course_id) : undefined;
          return (
            <li key={r.id} class={r.active ? '' : 'inactive'}>
              <div class="grow"><strong>{r.title}</strong> <CourseDot color={c?.color} name={c?.name} /><div class="muted small">{describe(r)}</div></div>
              <button class="small" onClick={() => act(() => api.updateRule(r.id, { active: !r.active }))}>{r.active ? 'Pause' : 'Resume'}</button>
              <button class="small danger" onClick={() => { if (confirm('Delete rule? Untouched future occurrences are removed; past and edited ones stay.')) act(() => api.deleteRule(r.id)); }}>Delete</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SyncView({ ctx }: { ctx: AppCtx }) {
  const [runs, setRuns] = useState<SyncRun[] | null>(null);
  useEffect(() => { api.syncRuns().then(setRuns).catch(ctx.reportError); }, [ctx.version]);
  return (
    <section>
      <div class="card note">
        <p><strong>Moodle is not connected yet.</strong> Access has not been proven with a real account. The planned first connection is TAU Moodle's calendar export (deadlines only), stored as a server-side secret. See <code>docs/moodle-feasibility.md</code>.</p>
      </div>
      <button onClick={() => api.syncNow().then(ctx.refresh).catch(ctx.reportError)}>Sync now</button>
      <h3>Recent runs</h3>
      {!runs ? <p class="muted">Loading…</p> : runs.length === 0 ? <p class="muted">No sync has ever run.</p> : (
        <table>
          <thead><tr><th>Started</th><th>Status</th><th>Seen</th><th>New</th><th>Updated</th><th>Missing</th><th>Conflicts</th><th>Error</th></tr></thead>
          <tbody>{runs.map((r) => (
            <tr key={r.id}><td>{fmtDateTime(r.started_at)}</td><td>{r.status}</td><td>{r.seen}</td><td>{r.created}</td><td>{r.updated}</td><td>{r.missing}</td><td>{r.conflicts}</td><td>{r.error ?? ''}</td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
