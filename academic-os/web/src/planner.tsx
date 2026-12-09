import { useEffect, useState } from 'preact/hooks';
import { api, type AutoPlanResult, type TodayItem } from './api';
import { fmtDateTime, fmtTime, minutes, WEEKDAYS } from './format';
import type { AppCtx } from './main';
import { RateButtons } from './topics';

/** Shows what the last auto-plan did, including deadlines it could not fit. */
function PlanResult({ r, ctx }: { r: AutoPlanResult; ctx: AppCtx }) {
  if (!r.windows) return <p class="note">Set your study hours first (Study hours tab), then the planner can book sessions.</p>;
  return (
    <div class={r.unplaced.length ? 'note' : 'muted small'}>
      Planned {r.created} session{r.created === 1 ? '' : 's'} ({minutes(r.planned_minutes)}) for the next 14 days.
      {r.unestimated > 0 && ` ${r.unestimated} task(s) have no estimate, so they were skipped.`}
      {r.unplaced.length > 0 && (
        <>
          {' '}These don't fit in your study hours before their deadline. Add hours, lower an estimate, or accept the risk:
          <ul class="plain">
            {r.unplaced.map((u) => (
              <li key={u.id}>
                <button class="link" onClick={() => ctx.openTask(u.id)}>{u.title}</button>
                {' '}· {minutes(u.minutes)} short{u.due_at ? ` · due ${fmtDateTime(u.due_at)}` : ''}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function PlanButton({ ctx }: { ctx: AppCtx }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AutoPlanResult | null>(null);
  const run = async () => {
    setBusy(true);
    try { setResult(await api.autoPlan()); ctx.refresh(); } catch (e) { ctx.reportError(e); } finally { setBusy(false); }
  };
  return (
    <>
      <button class="primary" disabled={busy} onClick={run} title="Books sessions for open tasks into your study hours, nearest deadline first">
        {busy ? 'Planning…' : 'Plan my next 2 weeks'}
      </button>
      {result && <PlanResult r={result} ctx={ctx} />}
    </>
  );
}

const KIND_LABEL: Record<TodayItem['kind'], string> = { session: 'Session', review: 'Review', due: 'Due', focus: 'Focus' };

/** Overview's first card: today's work in order. */
export function TodayCard({ items, ctx }: { items: TodayItem[]; ctx: AppCtx }) {
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); ctx.refresh(); } catch (e) { ctx.reportError(e); } };
  return (
    <section class="card today">
      <div class="topic-head">
        <h3 class="grow">Today</h3>
        <PlanButton ctx={ctx} />
      </div>
      {items.length === 0 && <p class="muted small">Nothing left for today. Plan ahead, or rest.</p>}
      <ol class="today-list">
        {items.map((i) => (
          <li key={`${i.kind}:${i.session_id ?? i.task_id ?? i.topic_id}`} class={`t-${i.kind}`}>
            <span class="kind">{i.start_at ? fmtTime(i.start_at) : KIND_LABEL[i.kind]}</span>
            <span class="grow">
              {i.task_id ? <button class="link left" onClick={() => ctx.openTask(i.task_id!)}>{i.title}</button> : <strong>{i.title}</strong>}
              <span class="muted small">{i.minutes ? ` · ${minutes(i.minutes)}` : ''}{i.note ? ` · ${i.note}` : ''}</span>
            </span>
            {i.kind === 'session' && i.session_id && (
              <button class="small" onClick={() => act(() => api.updateSession(i.session_id!, { status: 'done' }))}>Done</button>
            )}
            {i.kind === 'review' && i.topic_id && i.task_id && (
              <RateButtons label="Rate recall to finish this review" onRate={(r) => act(() => api.rateTopic(i.topic_id!, { rating: r, task_id: i.task_id! }))} />
            )}
            {i.kind === 'focus' && i.topic_id && (
              <RateButtons label="Rate recall after studying" onRate={(r) => act(() => api.rateTopic(i.topic_id!, { rating: r }))} />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

interface Row { weekday: number; start_time: string; end_time: string }
const PRESET: Row[] = [0, 1, 2, 3, 4].map((d) => ({ weekday: d, start_time: '18:00', end_time: '21:00' }));

export function StudyHoursView({ ctx }: { ctx: AppCtx }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [auto, setAuto] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    Promise.all([api.studyWindows(), api.settings()])
      .then(([w, s]) => { setRows(w.map(({ weekday, start_time, end_time }) => ({ weekday, start_time, end_time }))); setAuto(s.auto_plan); })
      .catch(ctx.reportError);
  }, []);
  if (!rows) return <p class="muted">Loading…</p>;
  const update = (i: number, patch: Partial<Row>) => { setSaved(false); setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r))); };
  const total = rows.reduce((a, r) => {
    const [sh, sm] = r.start_time.split(':').map(Number) as [number, number];
    const [eh, em] = r.end_time.split(':').map(Number) as [number, number];
    return a + Math.max(0, eh * 60 + em - sh * 60 - sm);
  }, 0);
  const save = async () => {
    try { await api.setStudyWindows(rows); setSaved(true); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  return (
    <section>
      <p class="muted">When are you willing to study? The planner only books sessions inside these hours, around anything already in your calendar, with a 10-minute break between sessions.</p>
      <ul class="plain hours">
        {rows.map((r, i) => (
          <li key={i} class="inline-form">
            <select value={r.weekday} aria-label="Day" onChange={(e) => update(i, { weekday: Number((e.target as HTMLSelectElement).value) })}>
              {WEEKDAYS.map((d, k) => <option key={k} value={k}>{d}</option>)}
            </select>
            <input type="time" value={r.start_time} aria-label="From" onInput={(e) => update(i, { start_time: (e.target as HTMLInputElement).value })} />
            <span>–</span>
            <input type="time" value={r.end_time} aria-label="To" onInput={(e) => update(i, { end_time: (e.target as HTMLInputElement).value })} />
            <button class="small danger" aria-label="Remove" onClick={() => { setSaved(false); setRows(rows.filter((_, j) => j !== i)); }}>✕</button>
          </li>
        ))}
      </ul>
      <div class="inline-form">
        <button onClick={() => { setSaved(false); setRows([...rows, { weekday: 0, start_time: '18:00', end_time: '20:00' }]); }}>+ Add hours</button>
        {rows.length === 0 && <button onClick={() => { setSaved(false); setRows(PRESET); }}>Use Sun–Thu 18:00–21:00</button>}
        <button class="primary" onClick={save}>Save</button>
        <span class="muted small">{minutes(total)} a week{saved ? ' · saved' : ''}</span>
      </div>
      <label class="inline-form">
        <input type="checkbox" checked={auto} onChange={async (e) => {
          const v = (e.target as HTMLInputElement).checked;
          try { setAuto((await api.updateSettings({ auto_plan: v })).auto_plan); } catch (err) { ctx.reportError(err); }
        }} />
        Re-plan automatically every 6 hours (new tasks and Moodle deadlines get sessions by themselves)
      </label>
      <p class="muted small">The planner never moves a session you created or edited. It only replaces its own untouched future sessions.</p>
      <div class="inline-form"><PlanButton ctx={ctx} /></div>
    </section>
  );
}
