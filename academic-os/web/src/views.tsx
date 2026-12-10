import { useEffect, useState } from 'preact/hooks';
import { TASK_TYPES, type TaskType } from '../../src/domain/types';
import { addDays, weekday } from '../../src/domain/time';
import { api, type AgendaSession, type ExamCountdown, type Overview, type Quote, type Suggestion, type TaskRow, type WeeklySummary } from './api';
import { fmtDate, fmtDateTime, fmtTime, minutes, PRIORITY_LABEL, todayLocalDate, TYPE_LABEL } from './format';
import type { AppCtx } from './main';
import { PlanButton } from './planner';
import { QuizLink, RateButtons, WeakList } from './topics';

export function CourseDot({ color, name }: { color?: string | null; name?: string | null }) {
  if (!name) return null;
  return <span class="course" dir="auto"><span class="dot" style={{ background: color ?? '#999' }} aria-hidden="true" />{name}</span>;
}

function TaskLine({ t, ctx }: { t: TaskRow; ctx: AppCtx }) {
  const c = t.course_id ? ctx.courseById.get(t.course_id) : undefined;
  const p = t.progress;
  const toggle = async (e: Event) => {
    e.stopPropagation();
    try { await api.updateTask(t.id, t.version, { status: t.status === 'done' ? 'todo' : 'done' }); ctx.refresh(); } catch (err) { ctx.reportError(err); }
  };
  // The row is clickable for mouse/touch; the title is a real button for keyboard and screen readers.
  return (
    <li class={`task p${t.priority} ${t.status}`} onClick={() => ctx.openTask(t.id)}>
      <input type="checkbox" checked={t.status === 'done'} onClick={toggle} aria-label={`Mark “${t.title}” complete`} />
      <div class="grow">
        <div class="title">
          <button class="link title-btn" dir="auto" onClick={(e) => { e.stopPropagation(); ctx.openTask(t.id); }}>{t.title}</button>
          {t.source === 'moodle' && <span class="badge">Imported</span>}
          {t.sync?.remote_status === 'missing' && <span class="badge warn">missing at source</span>}
          {t.sync?.conflicts && <span class="badge warn">edited vs source</span>}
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

/** One-line capture: title, type, minutes, course. Enter submits. Works with no LMS. */
function QuickAdd({ ctx }: { ctx: AppCtx }) {
  const [title, setTitle] = useState('');
  const [type, setType] = useState<TaskType>('study');
  const [mins, setMins] = useState('');
  const [course, setCourse] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      await api.createTask({ title, type, estimated_minutes: mins ? Number(mins) : null, course_id: course || null });
      setTitle(''); setMins('');
      ctx.refresh();
    } catch (err) { ctx.reportError(err); } finally { setBusy(false); }
  };
  return (
    <form class="quick-add card" onSubmit={submit} aria-label="Quick add">
      <input class="grow" dir="auto" placeholder="Add a lecture, reading, assignment…" value={title}
        onInput={(e) => setTitle((e.target as HTMLInputElement).value)} aria-label="Title" maxLength={300} />
      <select value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value as TaskType)} aria-label="Type">
        {TASK_TYPES.map((x) => <option key={x} value={x}>{TYPE_LABEL[x]}</option>)}
      </select>
      <input type="number" class="narrow" min={5} step={5} placeholder="min" value={mins}
        onInput={(e) => setMins((e.target as HTMLInputElement).value)} aria-label="Estimated minutes" />
      {ctx.courses.length > 0 && (
        <select value={course} onChange={(e) => setCourse((e.target as HTMLSelectElement).value)} aria-label="Course">
          <option value="">No course</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      )}
      <button class="primary" type="submit" disabled={busy || !title.trim()}>Add</button>
    </form>
  );
}

function suggestionWhy(s: Suggestion): string {
  if (s.reason === 'overdue') return 'overdue';
  if (s.reason === 'deadline') return `due in ${s.days_left} day${s.days_left === 1 ? '' : 's'} · needs ~${minutes(s.per_day)}/day`;
  if (s.reason === 'review') return 'spaced review: rate your recall when done';
  if (s.reason === 'priority') return 'urgent, no deadline';
  return 'no deadline';
}

/** The one topic most worth studying today: weakest before the nearest exam. */
function FocusCard({ focus, ctx }: { focus: NonNullable<Overview['focus']>; ctx: AppCtx }) {
  const t = focus.topic;
  const rate = (r: number) => api.rateTopic(t.id, { rating: r }).then(ctx.refresh).catch(ctx.reportError);
  return (
    <section class="card focus">
      <h3>Focus topic</h3>
      <p>
        <strong dir="auto">{t.name}</strong>
        <span class="muted small"> · mastery {t.mastery === null ? 'not rated' : t.mastery.toFixed(1)} · {t.exam_title ?? 'exam'} in {focus.exam_in_days} day{focus.exam_in_days === 1 ? '' : 's'}</span>
      </p>
      <p class="muted small">Study it for about 25 minutes{t.quiz_url ? ', take its quiz,' : ''} then rate how well you can recall it:</p>
      {t.quiz_url && <QuizLink url={t.quiz_url} />}
      <RateButtons onRate={rate} />
    </section>
  );
}

/** Today's quote: one a day, on order, focus and saying no. */
function QuoteLine({ q }: { q: Quote }) {
  return (
    <figure class="quote">
      <blockquote>“{q.text}”</blockquote>
      <figcaption>{q.author} · <span class="muted">{q.source}</span></figcaption>
    </figure>
  );
}

function paceText(e: ExamCountdown, daily: number): string {
  switch (e.status) {
    case 'ready': return 'Prep time done';
    case 'on_pace': return 'On pace: the rest of the prep is planned';
    case 'needs_plan': return `${minutes(e.unscheduled ?? 0)} not planned yet: about ${minutes(e.per_day_needed)} a day`;
    case 'at_risk': return `Behind: needs ${minutes(e.per_day_needed)} a day, more than your ${minutes(daily)}`;
    default: return 'Add a prep estimate to see your pace';
  }
}

/** Days left to each exam, and whether the prep is on pace. */
function ExamCountdownCard({ o, ctx }: { o: Overview; ctx: AppCtx }) {
  return (
    <section class="card">
      <h3>Exam countdown</h3>
      <ul class="plain exams">
        {o.exams.map((e) => {
          const c = e.course_id ? ctx.courseById.get(e.course_id) : undefined;
          const pct = e.estimated ? Math.min(100, Math.round((e.done / e.estimated) * 100)) : 0;
          return (
            <li key={e.task_id} class={`exam ${e.status}`}>
              <div class="days" aria-label={`${e.days_left} days left`}>
                <strong>{e.days_left === 0 ? 'Today' : e.days_left}</strong>
                {e.days_left > 0 && <span>{e.days_left === 1 ? 'day' : 'days'}</span>}
              </div>
              <div class="grow">
                <button class="link" dir="auto" onClick={() => ctx.openTask(e.task_id)}>{e.title}</button>
                {c && <> · <CourseDot color={c.color} name={c.name} /></>}
                <div class="muted small">{fmtDate(e.due_at)}{e.estimated ? ` · ${minutes(e.done)} of ${minutes(e.estimated)} done` : ''}
                  {e.topics > 0 && ` · ${e.weak_topics} of ${e.topics} topic${e.topics === 1 ? '' : 's'} weak`}</div>
                {e.estimated !== null && <div class="bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>}
                <div class={`pace small ${e.status}`}>{paceText(e, o.budget.daily_minutes)}</div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function OverviewView({ ctx }: { ctx: AppCtx }) {
  const [o, setO] = useState<Overview | null>(null);
  useEffect(() => { api.overview().then(setO).catch(ctx.reportError); }, [ctx.version]);
  if (!o) return <p class="muted">Loading…</p>;
  const w = o.workload;
  const byDay = groupByDay(o.agenda);
  const paceShort = w.required_daily_minutes > w.planned_today_minutes;
  return (
    <div class="overview">
      <QuoteLine q={o.quote} />
      <QuickAdd ctx={ctx} />
      <section class="stats" aria-label="Workload">
        <Stat label="Needed per day to meet deadlines" value={minutes(w.required_daily_minutes)} warn={paceShort}
          hint={`${minutes(w.planned_today_minutes)} planned for the rest of today`} />
        <Stat label="Remaining effort" value={minutes(w.remaining_minutes)} hint={w.unestimated_tasks ? `+ ${w.unestimated_tasks} task(s) without estimate` : `${w.open_tasks} open task(s)`} />
        <Stat label="Planned next 7 days" value={minutes(w.scheduled_next_7d_minutes)} />
        <Stat label="Due ≤ 7 days, not planned" value={minutes(w.due_next_7d_unscheduled_minutes)} warn={w.due_next_7d_unscheduled_minutes > 0} />
      </section>
      <div class="cols">
        <section>
          {o.missed.length > 0 && <MissedSessions sessions={o.missed} ctx={ctx} />}
          {o.suggestions.length === 0 && o.budget.left_minutes === 0 && (
            <p class="muted small">Today's planned time already uses your {minutes(o.budget.daily_minutes)} study budget.</p>
          )}
          {o.focus && <FocusCard focus={o.focus} ctx={ctx} />}
          <div class="inline-form"><PlanButton ctx={ctx} /></div>
          {o.suggestions.length > 0 && (
            <section class="card">
              <h3>Suggested focus today</h3>
              <p class="muted small">{minutes(o.budget.suggested_minutes)} suggested of {minutes(o.budget.left_minutes)} left today ({minutes(o.budget.daily_minutes)} available, {minutes(o.budget.planned_today_minutes)} already planned).</p>
              <ol class="plain suggestions">
                {o.suggestions.map((s) => {
                  const c = s.course_id ? ctx.courseById.get(s.course_id) : undefined;
                  return (
                    <li key={s.task_id}>
                      <button class="link" dir="auto" onClick={() => ctx.openTask(s.task_id)}>{s.title}</button>
                      <span class="muted small"> · {minutes(s.minutes)} · {suggestionWhy(s)}</span>
                      {c && <> · <CourseDot color={c.color} name={c.name} /></>}
                    </li>
                  );
                })}
              </ol>
              <p class="muted small">Order: overdue work; then deadline work by the daily amount it still needs; then undated work by priority, favouring the course you studied least this week. Open a task to schedule it.</p>
            </section>
          )}
          {BUCKETS.map(([k, label]) => o.buckets[k].length > 0 && (
            <div key={k} class="bucket">
              <h3 class={k === 'overdue' ? 'danger' : ''}>{label} <span class="muted">({o.buckets[k].length})</span></h3>
              <ul class="tasks">{o.buckets[k].map((t) => <TaskLine key={t.id} t={t} ctx={ctx} />)}</ul>
            </div>
          ))}
          {w.open_tasks === 0 && <p class="muted">No open tasks. Add one above.</p>}
        </section>
        <section>
          {o.exams.length > 0 && <ExamCountdownCard o={o} ctx={ctx} />}
          {o.weak_areas.length > 0 && (
            <section class="card">
              <h3>Weak areas <a class="small" href="#/topics">all topics ›</a></h3>
              <WeakList items={o.weak_areas} ctx={ctx} />
            </section>
          )}
          {o.courses.length > 0 && <CourseBalanceTable o={o} ctx={ctx} />}
          <h3>Next 7 days</h3>
          {byDay.length === 0 && <p class="muted">No sessions planned.</p>}
          {byDay.map(([day, list]) => (
            <div key={day} class="day">
              <h4>{fmtDate(list[0]!.start_at)}</h4>
              {list.map((s) => <SessionLine key={s.id} s={s} ctx={ctx} />)}
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

/** Recovery: every missed session gets an explicit decision instead of silently rotting. */
function MissedSessions({ sessions, ctx }: { sessions: AgendaSession[]; ctx: AppCtx }) {
  const act = (fn: () => Promise<unknown>) => fn().then(ctx.refresh).catch(ctx.reportError);
  const nextDaySameTime = (s: AgendaSession) => {
    // Same wall-clock time on the next day from today (not from the missed date).
    const start = new Date(s.start_at);
    const target = new Date();
    target.setDate(target.getDate() + 1);
    target.setHours(start.getHours(), start.getMinutes(), 0, 0);
    return target.toISOString();
  };
  return (
    <section class="card warn-card">
      <h3>Missed sessions ({sessions.length})</h3>
      <p class="muted small">Planned time that passed without being marked. Record it, move it, or let it go; skipped time goes back into the task's unplanned effort.</p>
      <ul class="plain missed">
        {sessions.map((s) => (
          <li key={s.id}>
            <div class="grow">
              <button class="link" dir="auto" onClick={() => ctx.openTask(s.task_id)}>{s.task_title}</button>
              <span class="muted small"> · {fmtDateTime(s.start_at)} · {minutes(Math.round((Date.parse(s.end_at) - Date.parse(s.start_at)) / 60000))}</span>
            </div>
            <div class="actions">
              <button class="small" onClick={() => act(() => api.updateSession(s.id, s.version, { status: 'done' }))}>I did it</button>
              <button class="small" onClick={() => act(() => api.updateSession(s.id, s.version, { start_at: nextDaySameTime(s) }))}>Move to tomorrow</button>
              <button class="small" onClick={() => act(() => api.updateSession(s.id, s.version, { status: 'skipped' }))}>Skip</button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CourseBalanceTable({ o, ctx }: { o: Overview; ctx: AppCtx }) {
  return (
    <section class="card">
      <h3>Course balance</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th scope="col">Course</th><th scope="col">Left</th><th scope="col">Due ≤7d</th><th scope="col">Done 7d</th><th scope="col">Planned 7d</th></tr></thead>
          <tbody>
            {o.courses.map((b) => {
              const c = b.course_id ? ctx.courseById.get(b.course_id) : undefined;
              return (
                <tr key={b.course_id ?? 'none'} class={b.neglected ? 'neglected' : ''}>
                  <td>{c ? <CourseDot color={c.color} name={c.name} /> : <span class="muted">No course</span>}
                    {b.neglected && <span class="badge warn" title="Open work, nothing done in the last 7 days and nothing planned in the next 7">neglected</span>}</td>
                  <td>{minutes(b.remaining_minutes)}</td><td>{minutes(b.due_next_7d_minutes)}</td>
                  <td>{minutes(b.done_last_7d_minutes)}</td><td>{minutes(b.planned_next_7d_minutes)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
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
    try { await api.updateSession(s.id, s.version, { status }); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  const past = s.end_at < new Date().toISOString();
  return (
    <div class={`session ${s.status} ${past && s.status === 'planned' ? 'missed' : ''}`} style={{ borderInlineStartColor: s.course_color ?? '#999' }}>
      <span class="time">{fmtTime(s.start_at)}–{fmtTime(s.end_at)}</span>
      <button class="link grow left" dir="auto" onClick={() => ctx.openTask(s.task_id)}>{s.task_title}</button>
      {s.course_name && <span class="muted small" dir="auto">{s.course_name}</span>}
      {s.status === 'planned'
        ? <><button class="small" onClick={() => mark('done')}>Done</button><button class="small" onClick={() => mark('skipped')}>Skip</button></>
        : <button class="small" onClick={() => mark('planned')} aria-label={`Undo ${s.status}`}>{s.status} ↺</button>}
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
        <select value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value as typeof status)} aria-label="Status filter">
          <option value="open">Open</option><option value="closed">Done / cancelled</option><option value="all">All</option>
        </select>
        <select value={course} onChange={(e) => setCourse((e.target as HTMLSelectElement).value)} aria-label="Course filter">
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

/** Last week in numbers and what this week holds (the same as Sunday's notification). */
function WeeklyCard({ ctx }: { ctx: AppCtx }) {
  const [s, setS] = useState<WeeklySummary | null>(null);
  useEffect(() => { api.weeklySummary().then(setS).catch(ctx.reportError); }, [ctx.version]);
  if (!s) return null;
  const n = s.next_week;
  return (
    <section class="card weekly">
      <h3>Your week</h3>
      <div class="weekly-cols">
        <div>
          <h4>Last 7 days</h4>
          <p><strong>{minutes(s.studied_minutes)}</strong> studied in {s.sessions_done} session{s.sessions_done === 1 ? '' : 's'}
            {s.sessions_skipped > 0 && <span class="muted"> ({s.sessions_skipped} skipped)</span>}</p>
          {s.by_course.length > 0 && (
            <ul class="plain small">
              {s.by_course.map((c) => <li key={c.course_id ?? 'none'}><CourseDot color={c.color} name={c.name ?? 'No course'} /> {minutes(c.minutes)}</li>)}
            </ul>
          )}
          <p class="small">{s.tasks_done} task{s.tasks_done === 1 ? '' : 's'} done · {s.reviews_done} review{s.reviews_done === 1 ? '' : 's'} · {s.topics_rated} topic{s.topics_rated === 1 ? '' : 's'} rated</p>
        </div>
        <div>
          <h4>Needs work</h4>
          {s.weak_topics.length === 0 ? <p class="muted small">No weak topics.</p> : (
            <ul class="plain small">{s.weak_topics.map((t) => <li key={t.id} dir="auto">{t.name} <span class="muted">· {t.mastery === null ? 'not rated' : `mastery ${t.mastery.toFixed(1)}`}</span></li>)}</ul>
          )}
        </div>
        <div>
          <h4>Coming 7 days</h4>
          <p class="small"><strong>{minutes(n.planned_minutes)}</strong> planned · {n.tasks_due} task{n.tasks_due === 1 ? '' : 's'} due</p>
          {n.exams.length > 0 && (
            <ul class="plain small">{n.exams.map((e) => <li key={e.task_id} dir="auto">{e.title} <span class="muted">· {e.days_left === 0 ? 'today' : `in ${e.days_left} day${e.days_left === 1 ? '' : 's'}`}</span></li>)}</ul>
          )}
        </div>
      </div>
    </section>
  );
}

export function WeekView({ ctx }: { ctx: AppCtx }) {
  const weekStart = ctx.me?.week_start ?? 1;
  const startOf = (d: string) => addDays(d, -((weekday(d) - weekStart + 7) % 7));
  const [start, setStart] = useState(() => startOf(todayLocalDate()));
  useEffect(() => { setStart(startOf(todayLocalDate())); }, [weekStart]);
  const [sessions, setSessions] = useState<AgendaSession[]>([]);
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  useEffect(() => {
    const from = new Date(`${start}T00:00:00`).toISOString();
    const to = new Date(`${addDays(start, 7)}T00:00:00`).toISOString();
    api.sessions(from, to).then(setSessions).catch(ctx.reportError);
  }, [ctx.version, start]);
  const total = sessions.filter((s) => s.status !== 'skipped')
    .reduce((a, s) => a + (Date.parse(s.end_at) - Date.parse(s.start_at)) / 60_000, 0);
  const today = todayLocalDate();
  return (
    <section>
      <WeeklyCard ctx={ctx} />
      <div class="toolbar">
        <button onClick={() => setStart(addDays(start, -7))} aria-label="Previous week">‹ Prev</button>
        <button onClick={() => setStart(startOf(todayLocalDate()))}>This week</button>
        <button onClick={() => setStart(addDays(start, 7))} aria-label="Next week">Next ›</button>
        <span class="muted">{minutes(Math.round(total))} planned</span>
      </div>
      <div class="week">
        {days.map((d) => {
          const list = sessions.filter((s) => new Date(s.start_at).toDateString() === new Date(`${d}T00:00:00`).toDateString());
          return (
            <section key={d} class={`weekday ${d === today ? 'today' : ''}`} aria-label={fmtDate(new Date(`${d}T12:00:00`).toISOString())}>
              <h4>{fmtDate(new Date(`${d}T12:00:00`).toISOString())}</h4>
              {list.length === 0 && <p class="muted small">—</p>}
              {list.map((s) => <SessionLine key={s.id} s={s} ctx={ctx} />)}
            </section>
          );
        })}
      </div>
    </section>
  );
}
