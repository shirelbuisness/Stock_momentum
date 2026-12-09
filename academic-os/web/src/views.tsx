import { useEffect, useState } from 'preact/hooks';
import { addDays } from '../../src/domain/time';
import { api, type AgendaSession, type Overview, type TaskRow } from './api';
import { fmtDate, fmtDateTime, fmtTime, minutes, PRIORITY_LABEL, todayLocalDate, TYPE_LABEL } from './format';
import type { AppCtx } from './main';
import { WeakList } from './topics';
import { TodayCard } from './planner';

export function CourseDot({ color, name }: { color?: string | null; name?: string | null }) {
  if (!name) return null;
  return <span class="course"><span class="dot" style={{ background: color ?? '#999' }} />{name}</span>;
}

function TaskLine({ t, ctx }: { t: TaskRow; ctx: AppCtx }) {
  const c = t.course_id ? ctx.courseById.get(t.course_id) : undefined;
  const p = t.progress;
  const toggle = async (e: Event) => {
    e.stopPropagation();
    try { await api.updateTask(t.id, { status: t.status === 'done' ? 'todo' : 'done' }); ctx.refresh(); } catch (err) { ctx.reportError(err); }
  };
  return (
    <li class={`task p${t.priority} ${t.status}`} onClick={() => ctx.openTask(t.id)}>
      <input type="checkbox" checked={t.status === 'done'} onClick={toggle} aria-label="Mark complete" />
      <div class="grow">
        <div class="title">
          {t.title}
          {t.source === 'moodle' && <span class="badge">Moodle</span>}
          {t.sync?.remote_status === 'missing' && <span class="badge warn">missing in Moodle</span>}
          {t.sync?.conflicts && <span class="badge warn">edited vs Moodle</span>}
          {p.overdueSessions > 0 && <span class="badge warn">{p.overdueSessions} missed session(s)</span>}
        </div>
        <div class="meta">
          <CourseDot color={c?.color} name={c?.name} />
          <span>{TYPE_LABEL[t.type]}</span>
          {t.priority !== 2 && <span>{PRIORITY_LABEL[t.priority]}</span>}
          {t.due_at && <span>due {fmtDateTime(t.due_at)}</span>}
          {p.estimated !== null && (
            <span title="remaining / estimated; unscheduled">
              {minutes(p.remaining)} left of {minutes(p.estimated)}
              {p.unscheduled ? ` · ${minutes(p.unscheduled)} unscheduled` : ''}
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

const BUCKETS: [keyof Overview['buckets'], string][] = [
  ['overdue', 'Overdue'], ['today', 'Due today'], ['week', 'Due this week'], ['later', 'Later'], ['none', 'No deadline'],
];

export function OverviewView({ ctx }: { ctx: AppCtx }) {
  const [o, setO] = useState<Overview | null>(null);
  useEffect(() => { api.overview().then(setO).catch(ctx.reportError); }, [ctx.version]);
  if (!o) return <p class="muted">Loading…</p>;
  const w = o.workload;
  const byDay = groupByDay(o.agenda);
  return (
    <div class="overview">
      <TodayCard items={o.today_plan} ctx={ctx} />
      <section class="stats">
        <Stat label="Open tasks" value={String(w.open_tasks)} />
        <Stat label="Remaining effort" value={minutes(w.remaining_minutes)} hint={w.unestimated_tasks ? `+ ${w.unestimated_tasks} without estimate` : undefined} />
        <Stat label="Planned next 7 days" value={minutes(w.scheduled_next_7d_minutes)} />
        <Stat label="Due ≤ 7 days, not planned" value={minutes(w.due_next_7d_unscheduled_minutes)} warn={w.due_next_7d_unscheduled_minutes > 0} />
      </section>
      {w.at_risk.length > 0 && (
        <section class="card warn-card">
          <h3>Needs planning</h3>
          <ul class="plain">
            {w.at_risk.map((r) => (
              <li key={r.id}><button class="link" onClick={() => ctx.openTask(r.id)}>{r.title}</button> — due {fmtDateTime(r.due_at)}, {minutes(r.unscheduled)} not scheduled</li>
            ))}
          </ul>
        </section>
      )}
      {o.weak_areas.length > 0 && (
        <section class="card">
          <h3>Weak areas <a class="small" href="#/topics">all topics ›</a></h3>
          <WeakList items={o.weak_areas} ctx={ctx} />
        </section>
      )}
      <div class="cols">
        <section>
          {BUCKETS.map(([k, label]) => o.buckets[k].length > 0 && (
            <div key={k} class="bucket">
              <h3 class={k === 'overdue' ? 'danger' : ''}>{label} <span class="muted">({o.buckets[k].length})</span></h3>
              <ul class="tasks">{o.buckets[k].map((t) => <TaskLine key={t.id} t={t} ctx={ctx} />)}</ul>
            </div>
          ))}
          {w.open_tasks === 0 && <p class="muted">No open tasks. Add one with “+ Task”.</p>}
        </section>
        <section>
          <h3>Next 7 days</h3>
          {byDay.length === 0 && <p class="muted">No sessions planned.</p>}
          {byDay.map(([day, list]) => (
            <div key={day} class="day">
              <h4>{fmtDate(list[0]!.start_at)}</h4>
              {list.map((s) => <SessionLine key={s.id} s={s} ctx={ctx} />)}
            </div>
          ))}
          <p class="muted small">Last Moodle sync: {o.last_sync ? `${o.last_sync.status} · ${fmtDateTime(o.last_sync.started_at)}` : 'never (not connected)'}</p>
        </section>
      </div>
    </div>
  );
}

function Stat({ label, value, hint, warn }: { label: string; value: string; hint?: string; warn?: boolean }) {
  return (
    <div class={`stat ${warn ? 'warn' : ''}`}>
      <div class="value">{value}</div>
      <div class="label">{label}</div>
      {hint && <div class="hint">{hint}</div>}
    </div>
  );
}

function groupByDay(sessions: AgendaSession[]): [string, AgendaSession[]][] {
  const m = new Map<string, AgendaSession[]>();
  for (const s of sessions) {
    const k = new Date(s.start_at).toDateString();
    (m.get(k) ?? m.set(k, []).get(k)!).push(s);
  }
  return [...m.entries()];
}

function SessionLine({ s, ctx }: { s: AgendaSession; ctx: AppCtx }) {
  const mark = async (status: 'done' | 'skipped' | 'planned') => {
    try { await api.updateSession(s.id, { status }); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  const past = s.end_at < new Date().toISOString();
  return (
    <div class={`session ${s.status} ${past && s.status === 'planned' ? 'missed' : ''}`} style={{ borderLeftColor: s.course_color ?? '#999' }}>
      <span class="time">{fmtTime(s.start_at)}–{fmtTime(s.end_at)}</span>
      <button class="link grow left" onClick={() => ctx.openTask(s.task_id)}>{s.task_title}</button>
      {s.course_name && <span class="muted small">{s.course_name}</span>}
      {s.status === 'planned'
        ? <><button class="small" onClick={() => mark('done')}>Done</button><button class="small" onClick={() => mark('skipped')}>Skip</button></>
        : <button class="small" onClick={() => mark('planned')}>{s.status} ↺</button>}
    </div>
  );
}

export function TasksView({ ctx }: { ctx: AppCtx }) {
  const [status, setStatus] = useState<'open' | 'closed' | 'all'>('open');
  const [course, setCourse] = useState('');
  const [rows, setRows] = useState<TaskRow[] | null>(null);
  useEffect(() => { api.tasks(status, course || undefined).then(setRows).catch(ctx.reportError); }, [ctx.version, status, course]);
  return (
    <section>
      <div class="toolbar">
        <select value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value as typeof status)}>
          <option value="open">Open</option><option value="closed">Done / cancelled</option><option value="all">All</option>
        </select>
        <select value={course} onChange={(e) => setCourse((e.target as HTMLSelectElement).value)}>
          <option value="">All courses</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      {!rows ? <p class="muted">Loading…</p> : rows.length === 0 ? <p class="muted">Nothing here.</p> : (
        <ul class="tasks">{rows.map((t) => <TaskLine key={t.id} t={t} ctx={ctx} />)}</ul>
      )}
    </section>
  );
}

export function WeekView({ ctx }: { ctx: AppCtx }) {
  const [start, setStart] = useState(() => {
    const t = todayLocalDate();
    return addDays(t, -new Date(`${t}T00:00:00`).getDay()); // Sunday
  });
  const [sessions, setSessions] = useState<AgendaSession[]>([]);
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  useEffect(() => {
    const from = new Date(`${start}T00:00:00`).toISOString();
    const to = new Date(`${addDays(start, 7)}T00:00:00`).toISOString();
    api.sessions(from, to).then(setSessions).catch(ctx.reportError);
  }, [ctx.version, start]);
  const total = sessions.filter((s) => s.status !== 'skipped')
    .reduce((a, s) => a + (Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000, 0);
  return (
    <section>
      <div class="toolbar">
        <button onClick={() => setStart(addDays(start, -7))}>‹ Prev</button>
        <button onClick={() => { const t = todayLocalDate(); setStart(addDays(t, -new Date(`${t}T00:00:00`).getDay())); }}>This week</button>
        <button onClick={() => setStart(addDays(start, 7))}>Next ›</button>
        <span class="muted">{minutes(Math.round(total))} planned</span>
      </div>
      <div class="week">
        {days.map((d) => {
          const list = sessions.filter((s) => new Date(s.start_at).toDateString() === new Date(`${d}T00:00:00`).toDateString());
          return (
            <div key={d} class={`weekday ${d === todayLocalDate() ? 'today' : ''}`}>
              <h4>{fmtDate(new Date(`${d}T12:00:00`).toISOString())}</h4>
              {list.length === 0 && <p class="muted small">—</p>}
              {list.map((s) => <SessionLine key={s.id} s={s} ctx={ctx} />)}
            </div>
          );
        })}
      </div>
    </section>
  );
}
