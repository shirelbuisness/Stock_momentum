import { useEffect, useState } from 'preact/hooks';
import { RATING_LABELS } from '../../src/domain/mastery';
import { api, ApiError, type Quiz, type QuizListItem, type QuizQuestion, type QuizResult } from './api';
import { fmtDate } from './format';
import type { AppCtx } from './main';

const MAX_PDF_BYTES = 10 * 1024 * 1024;

export async function fileToBase64(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Answer every question, then check: each topic gets a rating from its score, and its
 * next review is scheduled. With taskId (a review task), that review is completed too.
 */
export function QuizRunner({ questions, taskId, ctx, onDone }: {
  questions: QuizQuestion[]; taskId?: string; ctx: AppCtx; onDone?: (r: QuizResult) => void;
}) {
  const [picked, setPicked] = useState<Record<string, number>>({});
  const [result, setResult] = useState<QuizResult | null>(null);
  const [busy, setBusy] = useState(false);
  const left = questions.filter((q) => picked[q.id] === undefined).length;
  const byId = new Map(result?.results.map((r) => [r.question_id, r]));

  const check = async () => {
    setBusy(true);
    try {
      const r = await api.answerQuiz({ answers: questions.map((q) => ({ question_id: q.id, choice: picked[q.id]! })), task_id: taskId });
      setResult(r);
      onDone?.(r);
      ctx.refresh();
    } catch (e) { ctx.reportError(e); } finally { setBusy(false); }
  };

  return (
    <div class="quiz">
      <ol class="questions">
        {questions.map((q) => {
          const r = byId.get(q.id);
          return (
            <li key={q.id} class={r ? (r.correct ? 'right' : 'wrong') : ''}>
              <p dir="auto"><strong>{q.question}</strong>{q.topic_name && <span class="muted small"> · {q.topic_name}</span>}</p>
              <div role="radiogroup" aria-label={q.question}>
                {q.choices.map((c, i) => (
                  <label key={i} dir="auto" class={`choice${r && i === r.answer_index ? ' answer' : ''}${r && i === r.choice && !r.correct ? ' chosen' : ''}`}>
                    <input type="radio" name={q.id} disabled={!!result} checked={picked[q.id] === i}
                      onChange={() => setPicked({ ...picked, [q.id]: i })} />
                    {c}
                  </label>
                ))}
              </div>
              {r && <p class="small explain" dir="auto">{r.correct ? '✓ Correct. ' : '✗ Not quite. '}{r.explanation}</p>}
            </li>
          );
        })}
      </ol>
      {!result ? (
        <button class="primary" disabled={busy || left > 0} onClick={check}>
          {busy ? 'Checking…' : left ? `Answer ${left} more to check` : 'Check answers'}
        </button>
      ) : (
        <div class="note">
          <strong>{result.score.correct} of {result.score.total} right.</strong> Your topics were rated for you:
          <ul class="plain">
            {result.topics.map((t) => (
              <li key={t.topic_id}>
                {t.name}: {t.correct}/{t.total} → {t.rating} ({RATING_LABELS[t.rating]})
                {t.next_review_on && <span class="muted small"> · next review {fmtDate(`${t.next_review_on}T12:00:00`)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Paste notes or pick a PDF; Claude writes a quiz and links its questions to topics. */
export function QuizMaker({ ctx, courseId, onCreated }: { ctx: AppCtx; courseId: string; onCreated: (quiz: Quiz) => void }) {
  const [course, setCourse] = useState(courseId);
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setCourse(courseId), [courseId]);

  if (ctx.me && !ctx.me.ai_available) {
    return (
      <p class="muted small">
        Quizzes from your notes need an Anthropic API key on the server: run <code>wrangler secret put ANTHROPIC_API_KEY</code>.
      </p>
    );
  }
  const submit = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    if (file && file.size > MAX_PDF_BYTES) { setErr('That file is over 10 MB. Upload one lecture at a time.'); return; }
    setBusy(true);
    try {
      const body: Parameters<typeof api.createQuiz>[0] = { course_id: course || null };
      if (file && file.type === 'application/pdf') body.pdf_base64 = await fileToBase64(file);
      else body.text = file ? await file.text() : text;
      const quiz = await api.createQuiz(body);
      setText(''); setFile(null);
      onCreated(quiz);
      ctx.refresh();
    } catch (e2) {
      // The server's message is written for the user (too long, refused, daily limit).
      if (e2 instanceof ApiError && e2.status !== 500) setErr(e2.message); else ctx.reportError(e2);
    } finally { setBusy(false); }
  };
  return (
    <form class="quiz-maker" onSubmit={submit}>
      <div class="row">
        <select value={course} onChange={(e) => setCourse((e.target as HTMLSelectElement).value)} aria-label="Course">
          <option value="">No course</option>
          {ctx.courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <input type="file" accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown" aria-label="Notes file"
          onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)} />
      </div>
      {!file && (
        <textarea rows={5} dir="auto" placeholder="…or paste your lecture notes here" value={text}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
      )}
      {err && <p class="error small" role="alert">{err}</p>}
      <button type="submit" class="primary" disabled={busy || (!file && text.trim().length < 80)}>
        {busy ? 'Claude is reading your notes… (up to a minute)' : 'Write my quiz'}
      </button>
      <p class="muted small">Your notes are sent to Claude (Anthropic) to write the questions. They are not stored; the questions are.</p>
    </form>
  );
}

/** The quiz card on the Topics tab: make a quiz, take it, retake older ones. */
export function QuizzesCard({ ctx, courseId }: { ctx: AppCtx; courseId: string }) {
  const [list, setList] = useState<QuizListItem[]>([]);
  const [open, setOpen] = useState<{ id: string; title: string; questions: QuizQuestion[]; newTopics: string[]; run: number } | null>(null);
  useEffect(() => { api.quizzes().then(setList).catch(ctx.reportError); }, [ctx.version]);
  // run: a fresh runner per start, so Retake clears the previous answers.
  const show = (q: Quiz) => setOpen({ id: q.id, title: q.title, questions: q.questions, newTopics: q.new_topics, run: Date.now() });
  const start = (id: string) => api.quiz(id).then(show).catch(ctx.reportError);
  const shown = list.filter((q) => !courseId || q.course_id === courseId);
  return (
    <section class="card">
      <h3>Quiz me from my notes</h3>
      {open ? (
        <>
          <p><strong dir="auto">{open.title}</strong> <button class="small" onClick={() => setOpen(null)}>Close</button></p>
          {open.newTopics.length > 0 && <p class="muted small">New topics added from your notes: {open.newTopics.join(', ')}.</p>}
          <QuizRunner key={open.run} questions={open.questions} ctx={ctx} />
        </>
      ) : (
        <QuizMaker ctx={ctx} courseId={courseId} onCreated={show} />
      )}
      {shown.length > 0 && (
        <ul class="plain quiz-list">
          {shown.map((q) => (
            <li key={q.id}>
              <span class="grow" dir="auto">{q.title} <span class="muted small">· {fmtDate(q.created_at)} · {q.questions} questions{q.answered ? '' : ' · not taken'}</span></span>
              <button class="small" onClick={() => start(q.id)}>{q.answered ? 'Retake' : 'Take'}</button>
              <button class="small danger" aria-label="Delete quiz" onClick={() => api.deleteQuiz(q.id).then(ctx.refresh).catch(ctx.reportError)}>✕</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** On a review task: a short quiz from earlier questions on the topic, when there are any. */
export function ReviewQuiz({ ctx, topicId, taskId, onDone }: { ctx: AppCtx; topicId: string; taskId: string; onDone: () => void }) {
  const [qs, setQs] = useState<QuizQuestion[] | null>(null);
  const [started, setStarted] = useState(false);
  useEffect(() => { api.topicQuiz(topicId).then(setQs).catch(() => setQs([])); }, [topicId]);
  if (!qs?.length) return null;
  if (!started) return <button class="primary small" onClick={() => setStarted(true)}>Quiz me ({qs.length} questions)</button>;
  return <QuizRunner questions={qs} taskId={taskId} ctx={ctx} onDone={onDone} />;
}
