import { useEffect, useState } from 'preact/hooks';
import { RATING_LABELS } from '../../src/domain/mastery';
import type { Task, Topic } from '../../src/domain/types';
import { api, type PlanItem, type RateResult, type TopicBrief, type TopicSummary, type WeakArea } from './api';
import { fmtDate } from './format';
import type { AppCtx } from './main';

const REASON: Record<WeakArea['reasons'][number], string> = {
  unrated: 'not rated yet', low_mastery: 'low mastery', review_overdue: 'review overdue', stale: 'not rated in 30+ days',
};
const fmtMastery = (m: number | null) => (m === null ? '—' : m.toFixed(1));
const fmtLocal = (date: string) => fmtDate(`${date}T12:00:00`);
const examIn = (days: number | null) => (days === null ? null : days === 0 ? 'exam today' : `exam in ${days}d`);

/** 1–5 buttons; each shows what the number means on hover. */
export function RateButtons({ onRate, label }: { onRate: (r: number) => void; label?: string }) {
  return (
    <span class="rate" role="group" aria-label={label ?? 'Rate recall 1 to 5'}>
      {[1, 2, 3, 4, 5].map((r) => (
        <button key={r} class={`small r${r}`} title={`${r}: ${RATING_LABELS[r]}`} onClick={(e) => { e.stopPropagation(); onRate(r); }}>{r}</button>
      ))}
    </span>
  );
}

/** Shown after a rating when prerequisites of the rated topic are still weak. */
function PrereqHint({ result }: { result: RateResult | null }) {
  if (!result || !result.weak_prerequisites.length) return null;
  return (
    <p class="note">
      “{result.topic.name}” builds on topics that are still weak. Reviewing them first often fixes the real gap:{' '}
      {result.weak_prerequisites.map((p) => `${p.name} (${fmtMastery(p.mastery)})`).join(', ')}.
    </p>
  );
}

export function WeakList({ items, ctx }: { items: WeakArea[]; ctx: AppCtx }) {
  const [last, setLast] = useState<RateResult | null>(null);
  const rate = async (id: string, r: number) => {
    try { setLast(await api.rateTopic(id, { rating: r })); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  return (
    <>
      <PrereqHint result={last} />
      <ul class="plain topics">
        {items.map((w) => (
          <li key={w.topic.id}>
            <span class="grow">
              <strong>{w.topic.name}</strong>
              {w.topic.course_name && <span class="muted small"> · {w.topic.course_name}</span>}
              <span class="muted small"> · mastery {fmtMastery(w.topic.mastery)} · {w.reasons.map((r) => REASON[r]).join(', ')}</span>
              {examIn(w.exam_in_days) && <span class="badge warn">{examIn(w.exam_in_days)}</span>}
            </span>
            <RateButtons onRate={(r) => rate(w.topic.id, r)} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function TopicsView({ ctx }: { ctx: AppCtx }) {
  const [course, setCourse] = useState('');
  const [topics, setTopics] = useState<TopicSummary[] | null>(null);
  const [weak, setWeak] = useState<WeakArea[]>([]);
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [all, setAll] = useState<TopicSummary[]>([]);
  const [name, setName] = useState('');
  const [last, setLast] = useState<RateResult | null>(null);

  useEffect(() => {
    const c = course || undefined;
    Promise.all([api.topics(c), api.weakAreas(c), api.studyPlan(c), api.topics()])
      .then(([t, w, p, a]) => { setTopics(t); setWeak(w); setPlan(p); setAll(a); })
      .catch(ctx.reportError);
  }, [ctx.version, course]);

  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  const rate = (id: string, r: number) => act(async () => setLast(await api.rateTopic(id, { rating: r })));
  const nameOf = new Map(all.map((t) => [t.id, t.name]));

  return (
    <section>
      <div class="toolbar">
        <select value={course} onChange={(e) => setCourse((e.target as HTMLSelectElement).value)}>
          <option value="">All courses</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <form class="inline-form" style={{ margin: 0 }} onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) act(async () => { await api.createTopic({ name, course_id: course || null }); setName(''); });
        }}>
          <input placeholder="New topic, e.g. Krebs cycle" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} maxLength={200} />
          <button type="submit" class="primary">Add topic</button>
        </form>
      </div>
      <p class="muted small">Rate recall after studying or after the topic's quiz: {Object.entries(RATING_LABELS).map(([k, v]) => `${k} = ${v}`).join(' · ')}.</p>
      <PrereqHint result={last} />
      {!topics ? <p class="muted">Loading…</p> : topics.length === 0 ? <p class="muted">No topics yet. Add the topics of a course to track mastery and get review reminders.</p> : (
        <div class="cols">
          <div>
            <h3>All topics</h3>
            <ul class="plain topics card">
              {topics.map((t) => (
                <TopicRow key={t.id} t={t} all={all} nameOf={nameOf} onRate={(r) => rate(t.id, r)} act={act} />
              ))}
            </ul>
          </div>
          <div>
            <section class="card">
              <h3>Weak areas</h3>
              {weak.length ? <WeakList items={weak} ctx={ctx} /> : <p class="muted small">Nothing weak right now.</p>}
            </section>
            <section class="card">
              <h3>Suggested study order</h3>
              <p class="muted small">Prerequisites first, then nearest exam, then weakest.</p>
              <ol class="plan">
                {plan.map((p) => (
                  <li key={p.topic.id} class={p.ready ? '' : 'blocked'}>
                    {p.topic.name} <span class="muted small">({fmtMastery(p.topic.mastery)})</span>
                    {!p.ready && <span class="small warn-text"> · review first: {p.weak_prerequisites.map((w: TopicBrief) => w.name).join(', ')}</span>}
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </div>
      )}
    </section>
  );
}

function TopicRow({ t, all, nameOf, onRate, act }: {
  t: TopicSummary; all: TopicSummary[]; nameOf: Map<string, string>; onRate: (r: number) => void;
  act: (fn: () => Promise<unknown>) => void;
}) {
  const candidates = all.filter((x) => x.id !== t.id && !t.prerequisites.includes(x.id));
  return (
    <li class="topic">
      <div class="topic-head">
        <strong class="grow">{t.name}</strong>
        <RateButtons onRate={onRate} />
      </div>
      <div class="meta muted small">
        {t.course_name && <span>{t.course_name}</span>}
        <span>mastery {fmtMastery(t.mastery)}{t.ratings ? ` (${t.ratings} rating${t.ratings > 1 ? 's' : ''})` : ''}</span>
        {t.next_review_on && <span class={t.review_due ? 'warn-text' : ''}>next review {fmtLocal(t.next_review_on)}</span>}
        {t.exam_on && <span>{t.exam_title} {fmtLocal(t.exam_on)}</span>}
        {t.stale && <span class="warn-text">stale</span>}
      </div>
      <div class="meta small">
        <span class="muted">Needs first:</span>
        {t.prerequisites.map((p) => (
          <span key={p} class="chip-inline">{nameOf.get(p) ?? '?'}
            <button class="link danger" aria-label="Remove prerequisite" onClick={() => act(() => api.removePrerequisite(t.id, p))}>✕</button>
          </span>
        ))}
        <select value="" aria-label="Add prerequisite" onChange={(e) => {
          const v = (e.target as HTMLSelectElement).value;
          if (v) act(() => api.addPrerequisite(t.id, v));
        }}>
          <option value="">+ prerequisite…</option>
          {candidates.map((c) => <option key={c.id} value={c.id}>{c.name}{c.course_name ? ` (${c.course_name})` : ''}</option>)}
        </select>
        <button class="small" onClick={() => act(() => api.updateTopic(t.id, t.version, { active: 0 }))} title="Stop reviews and hide from lists">Pause</button>
        <button class="small danger" onClick={() => { if (confirm(`Delete topic “${t.name}” and its ratings?`)) act(() => api.deleteTopic(t.id)); }}>Delete</button>
      </div>
      <div class="meta small">
        {t.quiz_url && <QuizLink url={t.quiz_url} />}
        <QuizUrlEdit t={t} act={act} />
      </div>
    </li>
  );
}

/** Opens the topic's quiz (Moodle or anywhere else) in a new tab. */
export function QuizLink({ url, primary }: { url: string; primary?: boolean }) {
  let host = url;
  try { host = new URL(url).hostname; } catch { /* shown as is */ }
  return (
    <a class={`button small quiz-link${primary ? ' primary' : ''}`} href={url} target="_blank" rel="noopener noreferrer" title={url}>
      Open quiz ↗ <span class="muted small">{host}</span>
    </a>
  );
}

function QuizUrlEdit({ t, act }: { t: TopicSummary; act: (fn: () => Promise<unknown>) => void }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState(t.quiz_url ?? '');
  if (!open) {
    return <button class="small" onClick={() => { setUrl(t.quiz_url ?? ''); setOpen(true); }}>{t.quiz_url ? 'Change quiz link' : '+ Quiz link'}</button>;
  }
  return (
    <form class="inline-form" style={{ margin: 0 }} onSubmit={(e) => {
      e.preventDefault();
      act(async () => { await api.updateTopic(t.id, t.version, { quiz_url: url.trim() || null }); setOpen(false); });
    }}>
      <input type="url" placeholder="https://moodle…/mod/quiz/view.php?id=…" value={url} aria-label="Quiz link"
        onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
      <button type="submit" class="primary small">Save</button>
      {t.quiz_url && <button type="button" class="small danger" onClick={() => act(async () => { await api.updateTopic(t.id, t.version, { quiz_url: null }); setOpen(false); })}>Remove</button>}
      <button type="button" class="small" onClick={() => setOpen(false)}>Cancel</button>
    </form>
  );
}

/** Task panel section: which topics this task covers, and rating them (a review task asks for its rating). */
export function TaskTopics({ ctx, task, reload }: { ctx: AppCtx; task: Task; reload: () => Promise<void> }) {
  const [linked, setLinked] = useState<Topic[]>([]);
  const [all, setAll] = useState<TopicSummary[]>([]);
  const [last, setLast] = useState<RateResult | null>(null);
  const load = () => Promise.all([api.taskTopics(task.id), api.topics()]).then(([l, a]) => { setLinked(l); setAll(a); }).catch(ctx.reportError);
  useEffect(() => { load(); }, [task.id]);

  const run = async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); await reload(); ctx.refresh(); } catch (e) { ctx.reportError(e); }
  };
  const rate = (topicId: string, r: number) => run(async () => setLast(await api.rateTopic(topicId, { rating: r, task_id: task.id })));
  const ids = linked.map((t) => t.id);
  const reviewOf = task.review_topic_id ? all.find((t) => t.id === task.review_topic_id) : undefined;
  const options = all
    .filter((t) => !ids.includes(t.id))
    .sort((a, b) => Number(b.course_id === task.course_id) - Number(a.course_id === task.course_id));
  const isExam = task.type === 'quiz' || task.type === 'exam_prep';

  return (
    <section class="sub">
      <h3>Topics</h3>
      {reviewOf && task.status !== 'done' && (
        <div class="note">
          Review of <strong dir="auto">{reviewOf.name}</strong>.{' '}
          {reviewOf.quiz_url ? 'Take its quiz, then rate how it went.' : 'Try to recall it without notes, then rate how it went.'}{' '}
          Rating marks this review done and schedules the next one.
          {reviewOf.quiz_url && <QuizLink url={reviewOf.quiz_url} primary />}
          <div><RateButtons onRate={(r) => rate(reviewOf.id, r)} /></div>
        </div>
      )}
      <PrereqHint result={last} />
      {isExam && !ids.length && <p class="muted small">No topics listed: this exam covers every topic of its course.</p>}
      <ul class="plain">
        {linked.map((t) => (
          <li key={t.id} class="topic-head">
            <span class="grow">{t.name}</span>
            <RateButtons onRate={(r) => rate(t.id, r)} />
            <button class="small danger" aria-label="Unlink topic" onClick={() => run(() => api.setTaskTopics(task.id, ids.filter((x) => x !== t.id)))}>✕</button>
          </li>
        ))}
      </ul>
      {options.length > 0 && (
        <select value="" aria-label="Link a topic" onChange={(e) => {
          const v = (e.target as HTMLSelectElement).value;
          if (v) run(() => api.setTaskTopics(task.id, [...ids, v]));
        }}>
          <option value="">+ link a topic…</option>
          {options.map((t) => <option key={t.id} value={t.id}>{t.name}{t.course_name ? ` (${t.course_name})` : ''}</option>)}
        </select>
      )}
      {!all.length && <p class="muted small">Add topics in the Topics tab to link them here.</p>}
    </section>
  );
}
