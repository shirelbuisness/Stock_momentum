import { useEffect, useState } from 'preact/hooks';
import { api, type AutoPlanResult } from './api';
import { fmtDateTime, minutes, WEEKDAYS } from './format';
import type { AppCtx } from './main';

/** Shows what the last auto-plan did, including deadlines it could not fit. */
function PlanResult({ r, ctx }: { r: AutoPlanResult; ctx: AppCtx }) {
  if (!r.windows) return <p class="note">Set your study hours first (Settings → Study hours), then the planner can book sessions.</p>;
  return (
    <div class={r.unplaced.length ? 'note' : 'muted small'}>
      Planned {r.created} session{r.created === 1 ? '' : 's'} ({minutes(r.planned_minutes)}) for the next 14 days, within your daily study budget.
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

interface Row { weekday: number; start_time: string; end_time: string }
const PRESET: Row[] = [0, 1, 2, 3, 4].map((d) => ({ weekday: d, start_time: '18:00', end_time: '21:00' }));

/** Settings card: weekly study hours, automatic re-planning, and a manual plan button. */
export function StudyHoursCard({ ctx }: { ctx: AppCtx }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api.studyWindows()
      .then((w) => setRows(w.map(({ weekday, start_time, end_time }) => ({ weekday, start_time, end_time }))))
      .catch(ctx.reportError);
  }, []);
  if (!rows || !ctx.me) return <section class="card"><h3>Study hours</h3><p class="muted">Loading…</p></section>;
  const me = ctx.me;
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
    <section class="card">
      <h3>Study hours</h3>
      <p class="muted small">When are you willing to study? The planner books sessions only inside these hours, around anything already in your calendar, with a 10-minute break between sessions, and never more than your daily study time.</p>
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
        <input type="checkbox" checked={me.auto_plan} onChange={async (e) => {
          const v = (e.target as HTMLInputElement).checked;
          try { ctx.setMe(await api.updateMe(me.version, { auto_plan: v })); } catch (err) { ctx.reportError(err); }
        }} />
        Re-plan automatically every 6 hours (new tasks and Moodle deadlines get sessions by themselves)
      </label>
      <p class="muted small">The planner never moves a session you created or edited. It only replaces its own untouched future sessions.</p>
      <div class="inline-form"><PlanButton ctx={ctx} /></div>
    </section>
  );
}
