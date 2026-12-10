import { MoodleCard } from './moodle';
import { RemindersCard } from './reminders';
import { useEffect, useState } from 'preact/hooks';
import { TASK_TYPES, type RecurrenceRule, type SyncRun, type TaskType } from '../../src/domain/types';
import { api, type Integration, type LegacyStatus } from './api';
import { fmtDateTime, todayLocalDate, TYPE_LABEL, WEEKDAYS } from './format';
import type { AppCtx } from './main';
import { CourseDot } from './views';
import { StudyHoursCard } from './planner';

const PALETTE = ['#4f6bed', '#d9534f', '#2e9d5b', '#e08e0b', '#8a4fd8', '#13a3b5', '#c2407a', '#6b7280'];

export function CoursesView({ ctx }: { ctx: AppCtx }) {
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [inst, setInst] = useState('');
  const [color, setColor] = useState(PALETTE[ctx.courses.length % PALETTE.length]!);
  const act = (fn: () => Promise<unknown>) => fn().then(ctx.refresh).catch(ctx.reportError);
  const val = (e: Event) => (e.target as HTMLInputElement).value;
  return (
    <section>
      <form class="inline-form" onSubmit={(e) => {
        e.preventDefault();
        act(async () => {
          await api.createCourse({ name, code: code || null, institution: inst || null, color });
          setName(''); setCode(''); setColor(PALETTE[(ctx.courses.length + 1) % PALETTE.length]!);
        });
      }}>
        <input placeholder="Course name" dir="auto" value={name} onInput={(e) => setName(val(e))} required aria-label="Course name" />
        <input placeholder="Code (optional)" dir="auto" value={code} onInput={(e) => setCode(val(e))} aria-label="Course code" />
        <input placeholder="Institution (optional)" dir="auto" value={inst} onInput={(e) => setInst(val(e))} aria-label="Institution" />
        <input type="color" value={color} onInput={(e) => setColor(val(e))} aria-label="Color" />
        <button class="primary" type="submit">Add course</button>
      </form>
      <ul class="plain courses">
        {ctx.courses.map((c) => (
          <li key={c.id}>
            <input type="color" value={c.color} aria-label={`Color of ${c.name}`} onChange={(e) => act(() => api.updateCourse(c.id, c.version, { color: val(e) }))} />
            <input value={c.name} dir="auto" aria-label="Name" onChange={(e) => act(() => api.updateCourse(c.id, c.version, { name: val(e) }))} />
            <input value={c.code ?? ''} dir="auto" placeholder="code" aria-label="Course code" onChange={(e) => act(() => api.updateCourse(c.id, c.version, { code: val(e) || null }))} />
            <input value={c.institution ?? ''} dir="auto" placeholder="institution" aria-label="Institution" onChange={(e) => act(() => api.updateCourse(c.id, c.version, { institution: val(e) || null }))} />
            <button class="small" onClick={() => act(() => api.updateCourse(c.id, c.version, { archived: 1 }))}>Archive</button>
            <button class="small danger" onClick={() => { if (confirm(`Delete course “${c.name}”? Its tasks are kept without a course.`)) act(() => api.deleteCourse(c.id)); }}>Delete</button>
          </li>
        ))}
      </ul>
      {ctx.courses.length === 0 && <p class="muted">No courses yet. Courses are optional; tasks work without one.</p>}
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
              <button class="small" onClick={() => act(() => api.updateRule(r.id, r.version, { active: !r.active }))}>{r.active ? 'Pause' : 'Resume'}</button>
              <button class="small danger" onClick={() => { if (confirm('Delete rule? Untouched future occurrences are removed; past and edited ones stay.')) act(() => api.deleteRule(r.id)); }}>Delete</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SettingsView({ ctx }: { ctx: AppCtx }) {
  const [runs, setRuns] = useState<SyncRun[] | null>(null);
  const [tz, setTz] = useState(ctx.me?.timezone ?? '');
  const [budget, setBudget] = useState(String(ctx.me?.daily_study_minutes ?? 120));
  const [integrations, setIntegrations] = useState<Integration[] | null>(null);
  const [feedUrl, setFeedUrl] = useState('');
  const [feedLabel, setFeedLabel] = useState('');
  const [legacy, setLegacy] = useState<LegacyStatus | null>(null);
  useEffect(() => { setTz(ctx.me?.timezone ?? ''); setBudget(String(ctx.me?.daily_study_minutes ?? 120)); }, [ctx.me?.version]);
  useEffect(() => { api.syncRuns().then(setRuns).catch(ctx.reportError); }, [ctx.version]);
  useEffect(() => { api.integrations().then(setIntegrations).catch(ctx.reportError); }, [ctx.version]);
  useEffect(() => { if (ctx.me?.is_legacy_owner) api.legacyStatus().then(setLegacy).catch(ctx.reportError); }, [ctx.me?.is_legacy_owner, ctx.version]);
  const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones: string[] = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const saveMe = (b: Parameters<typeof api.updateMe>[1]) => api.updateMe(ctx.me!.version, b).then((m) => { ctx.setMe(m); ctx.refresh(); }).catch(ctx.reportError);
  const act = (fn: () => Promise<unknown>) => fn().then(ctx.refresh).catch(ctx.reportError);
  if (!ctx.me) return <p class="muted">Loading…</p>;
  return (
    <section class="settings">
      <section class="card">
        <h3>Time</h3>
        <form class="inline-form" onSubmit={(e) => { e.preventDefault(); saveMe({ timezone: tz }); }}>
          <label class="stack">Timezone
            <input list="tz-list" value={tz} onInput={(e) => setTz((e.target as HTMLInputElement).value)} />
          </label>
          <datalist id="tz-list">{zones.map((z) => <option key={z} value={z} />)}</datalist>
          <button type="submit" disabled={tz === ctx.me.timezone}>Save</button>
          {deviceTz !== ctx.me.timezone && <button type="button" onClick={() => saveMe({ timezone: deviceTz })}>Use this device's ({deviceTz})</button>}
        </form>
        <p class="muted small">Deadlines, “today” and recurring times are calculated in this timezone on every device.</p>
        <label class="stack">Week starts on
          <select value={ctx.me.week_start} onChange={(e) => saveMe({ week_start: Number((e.target as HTMLSelectElement).value) })}>
            {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
        </label>
        <form class="inline-form" onSubmit={(e) => { e.preventDefault(); saveMe({ daily_study_minutes: Number(budget) }); }}>
          <label class="stack">Study time available per day (minutes)
            <input type="number" min={0} max={960} step={15} value={budget} onInput={(e) => setBudget((e.target as HTMLInputElement).value)} />
          </label>
          <button type="submit" disabled={Number(budget) === ctx.me.daily_study_minutes}>Save</button>
        </form>
        <p class="muted small">“Suggested focus today” never adds up to more than this, minus what is already planned for today.</p>
      </section>
      <MoodleCard ctx={ctx} />
      <StudyHoursCard ctx={ctx} />
      <RemindersCard ctx={ctx} />
      <section class="card">
        <h3>Your data</h3>
        <p class="muted small">Downloads work in any browser. The calendar file imports into Google Calendar, Outlook, Apple Calendar and others; it is a snapshot, so download it again after changes.</p>
        <div class="actions">
          <a class="button" href="/api/export.ics" download>Download calendar (.ics)</a>
          <a class="button" href="/api/export.json" download>Download full backup (.json)</a>
        </div>
      </section>
      <section class="card">
        <h3>Calendar link (optional, instead of Moodle sign-in)</h3>
        <p class="muted small">Connect a calendar feed (for example a learning platform's calendar export) to import deadlines. Your feed link is stored encrypted and is never shown again. Tasks you edit keep your changes.</p>
        {!ctx.me.integrations_available && <p class="note">Not available: the server has no integration key configured.</p>}
        {integrations && integrations.map((i) => (
          <div key={i.id} class="integration">
            <div class="grow"><strong>{i.label ?? 'Calendar feed'}</strong> <span class="muted small">{i.host}</span>
              <div class="muted small">{i.last_synced_at ? `Last sync ${fmtDateTime(i.last_synced_at)}: ${i.last_status}` : 'Not synced yet'}{i.last_error ? ` · ${i.last_error}` : ''}</div>
            </div>
            <button class="small" onClick={() => api.syncNow().then(ctx.refresh).catch(ctx.reportError)}>Sync now</button>
            <button class="small danger" onClick={() => { if (confirm('Disconnect this feed? Imported tasks stay; they just stop updating.')) act(() => api.deleteIntegration(i.id)); }}>Disconnect</button>
          </div>
        ))}
        {ctx.me.integrations_available && integrations && integrations.length === 0 && (
          <form class="inline-form" onSubmit={(e) => { e.preventDefault(); act(async () => { await api.createIntegration({ provider: 'ical_feed', url: feedUrl, label: feedLabel || undefined }); setFeedUrl(''); setFeedLabel(''); }); }}>
            <input type="url" required placeholder="https://… calendar link" value={feedUrl} autocomplete="off" aria-label="Calendar feed link" onInput={(e) => setFeedUrl((e.target as HTMLInputElement).value)} />
            <input placeholder="Label (optional)" value={feedLabel} aria-label="Feed label" onInput={(e) => setFeedLabel((e.target as HTMLInputElement).value)} />
            <button class="primary" type="submit">Connect</button>
          </form>
        )}
        {runs && runs.length > 0 && (
          <div class="table-wrap">
            <table>
              <thead><tr><th>Started</th><th>Status</th><th>Seen</th><th>New</th><th>Updated</th><th>Missing</th><th>Conflicts</th><th>Error</th></tr></thead>
              <tbody>{runs.map((r) => (
                <tr key={r.id}><td>{fmtDateTime(r.started_at)}</td><td>{r.status}</td><td>{r.seen}</td><td>{r.created}</td><td>{r.updated}</td><td>{r.missing}</td><td>{r.conflicts}</td><td>{r.error ?? ''}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
      {ctx.me.is_legacy_owner && legacy && (
        <section class="card">
          <h3>Restore data from before accounts</h3>
          {legacy.claimed
            ? <p class="muted small">Already claimed. Nothing else to do.</p>
            : <>
                <p class="muted small">Rows created before multi-user support belong to no one until you claim them. Claiming is one-time and assigns them to this account only.</p>
                <p class="small">Unclaimed: {Object.entries(legacy.unowned).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ') || 'none'}</p>
                <button onClick={() => { if (confirm('Claim all unowned rows for this account? This cannot be undone from the app.')) act(() => api.claimLegacy()); }}>Claim unowned data</button>
              </>}
        </section>
      )}
    </section>
  );
}
