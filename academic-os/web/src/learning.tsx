import { useEffect, useState } from 'preact/hooks';
import { INTERVALS, type EvidenceKind, type FocusItem, type TopicLevel } from '../../src/domain/learning';
import { daysBetween } from '../../src/domain/time';
import { api, ApiError, type Learning, type TaskRow, type TopicView } from './api';
import { fmtDate, todayLocalDate } from './format';
import type { AppCtx } from './main';
import { CourseDot } from './views';

const LEVEL_LABEL: Record<TopicLevel, string> = { not_started: 'Not started', weak: 'Weak', solid: 'Solid', strong: 'Strong' };
const KIND_LABEL: Record<EvidenceKind, string> = {
  practice: 'Practice questions', quiz: 'Quiz or exam', assignment: 'Assignment', self_check: 'My own estimate',
};
const LEVEL_ORDER: TopicLevel[] = ['weak', 'not_started', 'solid', 'strong'];

const val = (e: Event) => (e.target as HTMLInputElement).value;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function inDays(from: string, to: string): string {
  const n = daysBetween(from, to);
  return n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
}

function reviewText(t: TopicView, today: string): string | null {
  if (!t.review_on) return null;
  const late = daysBetween(t.review_on, today);
  if (late > 0) return `Review overdue by ${late} day${late === 1 ? '' : 's'}`;
  return late === 0 ? 'Review due today' : `Review ${inDays(today, t.review_on)}`;
}

function Level({ t }: { t: TopicView }) {
  return <span class={`level ${t.level}`}>{LEVEL_LABEL[t.level]}{t.mastery !== null && ` ${t.mastery}%`}</span>;
}

function Why({ f, today }: { f: FocusItem; today: string }) {
  const unlocks = f.unlocks && <> <bdi>{f.unlocks}</bdi> builds on this.</>;
  if (f.reason === 'needed_for_deadline') return <><bdi>{f.deadline_task}</bdi> is due {inDays(today, f.deadline!)}.{unlocks}</>;
  if (f.reason === 'review_due') return <>Time to review, before it fades.</>;
  if (f.reason === 'weak') return <>{f.unlocks ? 'Not solid yet.' : 'Your recent results are weak.'}{unlocks}</>;
  return <>Ready to learn.</>;
}

const subFromHash = () => (location.hash === '#/learn/all' ? 'all' : 'next');

export function LearnView({ ctx }: { ctx: AppCtx }) {
  const [data, setData] = useState<Learning | null>(null);
  const [sub, setSub] = useState(subFromHash);
  const [notice, setNotice] = useState<string | null>(null);
  const load = () => api.learning().then((d) => { setData(d); return d; });
  useEffect(() => { load().catch(ctx.reportError); }, [ctx.version]);
  useEffect(() => {
    const on = () => { setSub(subFromHash()); setNotice(null); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  if (!data) return <p class="muted">Loading…</p>;

  const logged = async (id: string) => {
    try {
      const d = await load();
      const t = d.topics.find((x) => x.id === id);
      if (t) setNotice(`Saved. ${t.title}: ${LEVEL_LABEL[t.level].toLowerCase()}, ${t.mastery}%. Next review ${inDays(d.today, t.review_on!)}.`);
    } catch (e) { ctx.reportError(e); }
  };
  const props = { data, ctx, onLogged: logged };
  return (
    <div class="learn">
      <div role="status">{notice && <p class="note" dir="auto">{notice}</p>}</div>
      {sub === 'all' || !data.topics.length ? <AllTopics {...props} /> : <NextStep {...props} />}
    </div>
  );
}

interface ViewProps { data: Learning; ctx: AppCtx; onLogged: (id: string) => Promise<void> }

function NextStep({ data, ctx, onLogged }: ViewProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [later, setLater] = useState<string[]>([]);
  const [logging, setLogging] = useState<string | null>(null);
  const byId = new Map(data.topics.map((t) => [t.id, t]));
  // Picking or "Later" only reorders this visit's list; the engine's order returns next time.
  const rank = (f: FocusItem) => (f.topic_id === picked ? -1 : later.indexOf(f.topic_id) + 1);
  const items = [...data.focus].sort((a, b) => rank(a) - rank(b));
  const now = items[0];
  const all = <a class="button" href="#/learn/all">All topics ({data.topics.length})</a>;
  if (!now) {
    const next = data.topics.map((t) => t.review_on).filter((d): d is string => !!d).sort()[0];
    return <><section class="card next-card"><h2>Nothing due</h2><p>{next ? `Your next review is ${inDays(data.today, next)}.` : 'Add topics to get started.'}</p></section>{all}</>;
  }
  const t = byId.get(now.topic_id)!;
  const course = t.course_id ? ctx.courseById.get(t.course_id) : undefined;
  const pick = (id: string) => { setPicked(id); setLogging(null); };
  const postpone = (id: string) => { setPicked(null); setLater([...later.filter((x) => x !== id), id]); };
  return (
    <>
      <section class="card next-card" aria-label="Next step">
        <CourseDot color={course?.color} name={course?.name} />
        <h2 dir="auto">{t.title}</h2>
        <Level t={t} />
        <p><Why f={now} today={data.today} /></p>
        {logging === t.id
          ? <LogForm key={t.id} topic={t} onCancel={() => setLogging(null)} onSaved={async () => { await onLogged(t.id); setLogging(null); }} />
          : (
            <div class="actions">
              <button class="primary big" onClick={() => setLogging(t.id)}>Log a result</button>
              {items.length > 1 && <button class="big" onClick={() => postpone(t.id)}>Later</button>}
            </div>
          )}
      </section>
      {items.length > 1 && (
        <>
          <h3>After that</h3>
          <ul class="plain after">
            {items.slice(1).map((f) => (
              <li key={f.topic_id}>
                <button class="row" onClick={() => pick(f.topic_id)}>
                  <strong dir="auto">{f.title}</strong>
                  <div class="muted small"><Why f={f} today={data.today} /></div>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {all}
    </>
  );
}

function LogForm({ topic, onSaved, onCancel }: { topic: TopicView; onSaved: () => Promise<void>; onCancel: () => void }) {
  const [kind, setKind] = useState<EvidenceKind>('practice');
  const [got, setGot] = useState('');
  const [outOf, setOutOf] = useState('100');
  const [date, setDate] = useState(todayLocalDate());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const score = Math.round((Number(got) / Number(outOf)) * 100);
  const valid = got !== '' && Number(outOf) > 0 && score >= 0 && score <= 100;
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await api.addResult(topic.id, {
        kind, score, ...(date === todayLocalDate() ? {} : { occurred_at: new Date(`${date}T12:00:00`).toISOString() }),
      });
      await onSaved();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  };
  return (
    <form class="form log-form" onSubmit={submit} aria-label={`Log a result for ${topic.title}`}>
      <label>Score<input type="number" inputMode="decimal" min={0} max={outOf} step="any" value={got} onInput={(e) => setGot(val(e))} required ref={(el) => { if (el && !el.dataset.seen) { el.dataset.seen = '1'; el.focus(); } }} /></label>
      <label>Out of<input type="number" inputMode="decimal" min={1} step="any" value={outOf} onInput={(e) => setOutOf(val(e))} required /></label>
      <label>What was it?<select value={kind} onChange={(e) => setKind(val(e) as EvidenceKind)}>
        {(Object.keys(KIND_LABEL) as EvidenceKind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
      </select></label>
      <label>When<input type="date" max={todayLocalDate()} value={date} onInput={(e) => setDate(val(e))} required /></label>
      {kind === 'self_check' && <p class="muted small full">Your own estimate counts half, because people tend to overrate what they know.</p>}
      {error && <p class="error full" role="alert">{error}</p>}
      <div class="actions full">
        <button class="primary" type="submit" disabled={busy || !valid}>Save{valid ? ` ${score}%` : ''}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function AllTopics({ data, ctx, onLogged }: ViewProps) {
  const [open, setOpen] = useState<{ id: string; mode: 'log' | 'edit' } | null>(null);
  const groups = [...ctx.courses.map((c) => ({ id: c.id as string | null, name: c.name, color: c.color })), { id: null, name: 'No course', color: '#999' }]
    .map((c) => ({ ...c, topics: data.topics.filter((t) => t.course_id === c.id) }))
    .filter((g) => g.topics.length);
  const titles = new Map(data.topics.map((t) => [t.id, t.title]));
  return (
    <>
      {data.topics.length > 0 && <div class="toolbar"><a class="button" href="#/learn">‹ Next step</a></div>}
      <AddTopics ctx={ctx} first={!data.topics.length} />
      {/* One flat keyed list: a topic that changes course keeps its open form and unsaved edits. */}
      {groups.flatMap((g) => [
        <h3 key={`course-${g.id}`} class="group"><CourseDot color={g.color} name={g.name} /></h3>,
        ...g.topics.sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level) || (a.mastery ?? 0) - (b.mastery ?? 0)).map((t) => {
            const mode = open?.id === t.id ? open.mode : null;
            const toggle = (m: 'log' | 'edit') => setOpen(mode === m ? null : { id: t.id, mode: m });
            return (
              <article key={t.id} class="card">
                <div class="split"><strong dir="auto">{t.title}</strong><Level t={t} /></div>
                <div class="bar" aria-hidden="true"><i class={t.level} style={{ width: `${t.mastery ?? 0}%` }} /></div>
                <div class="split">
                  <span class="muted small">
                    {t.unmet.length > 0 && <>First: {t.unmet.map((id, i) => <>{i > 0 && ', '}<bdi>{titles.get(id)}</bdi></>)}{t.review_on && ' · '}</>}
                    {reviewText(t, data.today)}
                  </span>
                  <span class="actions">
                    <button class="small" aria-expanded={mode === 'log'} aria-label={`Log a result for ${t.title}`} onClick={() => toggle('log')}>Log</button>
                    <button class="small" aria-expanded={mode === 'edit'} aria-label={`Edit ${t.title}`} onClick={() => toggle('edit')}>Edit</button>
                  </span>
                </div>
                {mode === 'log' && <LogForm topic={t} onCancel={() => setOpen(null)} onSaved={async () => { await onLogged(t.id); setOpen(null); }} />}
                {mode === 'edit' && <EditTopic topic={t} data={data} ctx={ctx} onClose={() => setOpen(null)} />}
              </article>
            );
          }),
      ])}
      {data.topics.length > 0 && (
        <p class="muted small">Solid starts at 70%. Strong needs 85% and good tests on two different days. Reviews are spaced {INTERVALS.join(', ')} days apart while results stay good.</p>
      )}
    </>
  );
}

function AddTopics({ ctx, first }: { ctx: AppCtx; first: boolean }) {
  const [text, setText] = useState('');
  const [course, setCourse] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titles = text.split('\n').map((s) => s.trim()).filter(Boolean);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createTopics({ course_id: course || null, titles });
      setText('');
      ctx.refresh();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  };
  return (
    <details class="card" open={first}>
      <summary>Add topics</summary>
      <form class="form log-form" onSubmit={submit}>
        <label class="full">Topics, one per line<textarea dir="auto" rows={5} value={text} onInput={(e) => setText(val(e))} placeholder={'Paste the topic list from your syllabus'} /></label>
        <label>Course<select value={course} onChange={(e) => setCourse(val(e))}>
          <option value="">No course</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        {error && <p class="error full" role="alert">{error}</p>}
        <div class="actions full"><button class="primary" type="submit" disabled={busy || !titles.length}>Add{titles.length ? ` ${titles.length}` : ''}</button></div>
      </form>
    </details>
  );
}

/** Chosen items as removable chips, plus a menu to add more. */
function Picker({ label, chosen, options, onChange }: {
  label: string; chosen: string[]; options: { id: string; title: string }[]; onChange: (ids: string[]) => void;
}) {
  const byId = new Map(options.map((o) => [o.id, o.title]));
  const rest = options.filter((o) => !chosen.includes(o.id));
  return (
    <div class="field full">
      <div class="label">{label}</div>
      <div class="picked">
        {chosen.filter((id) => byId.has(id)).map((id) => (
          <button key={id} type="button" class="small" aria-label={`Remove ${byId.get(id)}`} onClick={() => onChange(chosen.filter((x) => x !== id))}><bdi>{byId.get(id)}</bdi> ×</button>
        ))}
      </div>
      <select value="" aria-label={label} disabled={!rest.length} onChange={(e) => { const id = val(e); if (id) onChange([...chosen, id]); (e.target as HTMLSelectElement).value = ''; }}>
        <option value="">{rest.length ? 'Add…' : 'Nothing to add'}</option>
        {rest.map((o) => <option key={o.id} value={o.id}>{o.title}</option>)}
      </select>
    </div>
  );
}

function EditTopic({ topic, data, ctx, onClose }: { topic: TopicView; data: Learning; ctx: AppCtx; onClose: () => void }) {
  // `base` is what the form started from: only fields changed here are sent.
  const [base] = useState(topic);
  const [title, setTitle] = useState(topic.title);
  const [course, setCourse] = useState(topic.course_id ?? '');
  const [requires, setRequires] = useState(topic.requires);
  const [taskIds, setTaskIds] = useState(topic.task_ids);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api.tasks('open').then(setTasks).catch((e) => setError(message(e))); }, []);
  const run = async (fn: () => Promise<unknown>, close = true) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (close) onClose();
      ctx.refresh();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409
        ? 'This topic changed on another device. Your edits are still here; save again to apply them.' : message(e));
      if (e instanceof ApiError && e.status === 409) ctx.refresh();
    } finally { setBusy(false); }
  };
  const save = (e: Event) => {
    e.preventDefault();
    run(() => api.updateTopic(topic.id, topic.version, {
      ...(title !== base.title && { title }),
      ...((course || null) !== base.course_id && { course_id: course || null }),
      ...(requires !== base.requires && { requires }),
      ...(taskIds !== base.task_ids && { task_ids: taskIds }),
    }));
  };
  const sameCourseFirst = <T extends { course_id: string | null }>(list: T[]) =>
    [...list].sort((a, b) => Number(b.course_id === base.course_id) - Number(a.course_id === base.course_id));
  return (
    <div class="topic-edit">
      <form class="form" onSubmit={save}>
        <label>Topic<input dir="auto" value={title} maxLength={200} onInput={(e) => setTitle(val(e))} required /></label>
        <label>Course<select value={course} onChange={(e) => setCourse(val(e))}>
          <option value="">No course</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        <Picker label="Learn these first" chosen={requires} onChange={setRequires}
          options={sameCourseFirst(data.topics.filter((t) => t.id !== topic.id))} />
        <Picker label="Needed for these tasks" chosen={taskIds} onChange={setTaskIds} options={sameCourseFirst(tasks)} />
        {error && <p class="error full" role="alert">{error}</p>}
        <div class="actions full">
          <button class="primary" type="submit" disabled={busy || !title.trim()}>Save</button>
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button" class="danger" disabled={busy} onClick={() => { if (confirm(`Delete “${topic.title}” and its results?`)) run(() => api.deleteTopic(topic.id)); }}>Delete topic</button>
        </div>
      </form>
      {topic.evidence.length > 0 && (
        <>
          <h4>Results</h4>
          <ul class="plain">
            {topic.evidence.map((r) => (
              <li key={r.id} class="split">
                <span class="small">{fmtDate(r.occurred_at)} · {KIND_LABEL[r.kind]} · {r.score}%</span>
                <button class="small" disabled={busy} aria-label={`Remove the ${r.score}% result`} onClick={() => { if (confirm('Remove this result?')) run(() => api.deleteResult(r.id), false); }}>Remove</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
