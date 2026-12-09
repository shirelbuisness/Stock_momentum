import { useState } from 'preact/hooks';
import { api, ApiError, type ImportResult, type PreviewAssessment, type SemesterPreview } from './api';
import { TYPE_LABEL } from './format';
import type { AppCtx } from './main';
import { fileToBase64 } from './quizzes';

const MAX_PDF_BYTES = 10 * 1024 * 1024;

/**
 * Upload a syllabus; Claude reads it into a preview; the student checks the dates, unticks what
 * is wrong, and imports. Nothing is saved before "Import".
 */
export function SemesterImport({ ctx }: { ctx: AppCtx }) {
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [into, setInto] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<SemesterPreview | null>(null);
  const [rows, setRows] = useState<PreviewAssessment[]>([]);
  const [topicOn, setTopicOn] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState<ImportResult | null>(null);

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.status !== 500) setErr(e.message); else ctx.reportError(e);
  };
  if (ctx.me && !ctx.me.ai_available) {
    return (
      <section class="card">
        <h3>Import a semester</h3>
        <p class="muted small">Reading a syllabus needs an Anthropic API key on the server: run <code>wrangler secret put ANTHROPIC_API_KEY</code>.</p>
      </section>
    );
  }

  const read = async (e: Event) => {
    e.preventDefault();
    setErr(null); setDone(null);
    if (file && file.size > MAX_PDF_BYTES) { setErr('That file is over 10 MB.'); return; }
    setBusy(true);
    try {
      const body: Parameters<typeof api.previewSyllabus>[0] = { course_id: into || null };
      if (file && file.type === 'application/pdf') body.pdf_base64 = await fileToBase64(file);
      else body.text = file ? await file.text() : text;
      const p = await api.previewSyllabus(body);
      setPreview(p);
      setRows(p.assessments);
      setTopicOn(Object.fromEntries(p.topics.filter((t) => !t.exists).map((t) => [t.name, true])));
    } catch (e2) { fail(e2); } finally { setBusy(false); }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.applyImport({
        course: preview.course,
        topics: preview.topics.filter((t) => topicOn[t.name]).map((t) => ({ name: t.name })),
        assessments: rows.filter((a) => a.include),
      });
      setDone(r); setPreview(null); setText(''); setFile(null);
      ctx.refresh();
    } catch (e2) { fail(e2); } finally { setBusy(false); }
  };
  const upd = (i: number, patch: Partial<PreviewAssessment>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const chosen = rows.filter((a) => a.include).length;
  const newTopics = Object.values(topicOn).filter(Boolean).length;

  return (
    <section class="card import">
      <h3>Import a semester</h3>
      {done && (
        <p class="note" role="status">
          Imported: {done.tasks_created} dated item{done.tasks_created === 1 ? '' : 's'} and {done.topics_created} topic{done.topics_created === 1 ? '' : 's'}
          {done.skipped_duplicates ? ` (${done.skipped_duplicates} already there, skipped)` : ''}. Exams within two weeks already have first reviews.
          Press “Plan my next 2 weeks” on Today to book study time.
        </p>
      )}
      {!preview ? (
        <form class="quiz-maker" onSubmit={read}>
          <p class="muted small">Upload the course syllabus or schedule. Claude finds the topics, exams and deadlines; you check them before anything is saved.</p>
          <div class="row">
            <select value={into} onChange={(e) => setInto((e.target as HTMLSelectElement).value)} aria-label="Import into">
              <option value="">New course (or match by code)</option>
              {ctx.courses.map((c) => <option key={c.id} value={c.id}>Add to {c.name}</option>)}
            </select>
            <input type="file" accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown" aria-label="Syllabus file"
              onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)} />
          </div>
          {!file && <textarea rows={4} dir="auto" placeholder="…or paste the syllabus text" value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />}
          {err && <p class="error small" role="alert">{err}</p>}
          <button type="submit" class="primary" disabled={busy || (!file && text.trim().length < 80)}>
            {busy ? 'Claude is reading the syllabus… (up to a minute)' : 'Read syllabus'}
          </button>
          <p class="muted small">The file is sent to Claude (Anthropic) and is not stored.</p>
        </form>
      ) : (
        <div class="preview">
          <p>
            {preview.course.id ? 'Adding to ' : 'New course: '}
            {preview.course.id ? <strong dir="auto">{preview.course.name}</strong> : (
              <input dir="auto" aria-label="Course name" value={preview.course.name}
                onInput={(e) => setPreview({ ...preview, course: { ...preview.course, name: (e.target as HTMLInputElement).value } })} />
            )}
            {preview.course.code && <span class="muted small"> · {preview.course.code}</span>}
          </p>
          {preview.warnings.length > 0 && (
            <div class="note"><strong>Check these:</strong><ul>{preview.warnings.map((w, i) => <li key={i} dir="auto">{w}</li>)}</ul></div>
          )}
          <h4>Exams and deadlines</h4>
          <table class="import-table">
            <thead><tr><th></th><th>Item</th><th>Type</th><th>Date</th><th>Time</th><th>Prep (h)</th></tr></thead>
            <tbody>
              {rows.map((a, i) => (
                <tr key={i} class={a.include ? '' : 'off'}>
                  <td><input type="checkbox" checked={a.include} aria-label={`Import ${a.title}`} onChange={(e) => upd(i, { include: (e.target as HTMLInputElement).checked })} /></td>
                  <td dir="auto">
                    <input value={a.title} aria-label="Title" onInput={(e) => upd(i, { title: (e.target as HTMLInputElement).value })} />
                    <div class="muted small">
                      {a.duplicate && <span class="badge">already added</span>}
                      {!a.due_date && <span class="badge warn">no date</span>}
                      {a.topics.length > 0 && <span> covers {a.topics.join(', ')}</span>}
                    </div>
                  </td>
                  <td class="small">{TYPE_LABEL[a.type]}{a.weight_percent ? <span class="muted"> · {a.weight_percent}%</span> : null}</td>
                  <td><input type="date" value={a.due_date ?? ''} aria-label="Date" onInput={(e) => {
                    const v = (e.target as HTMLInputElement).value || null;
                    upd(i, { due_date: v, due_time: v ? a.due_time : null });
                  }} /></td>
                  <td><input type="time" value={a.due_time ?? ''} aria-label="Time" disabled={!a.due_date} onInput={(e) => upd(i, { due_time: (e.target as HTMLInputElement).value || null })} /></td>
                  <td><input type="number" class="narrow" min={0} step={0.5} aria-label="Prep hours" value={a.estimated_minutes ? a.estimated_minutes / 60 : ''}
                    onInput={(e) => { const h = Number((e.target as HTMLInputElement).value); upd(i, { estimated_minutes: h > 0 ? Math.round(h * 60) : null }); }} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.topics.length > 0 && (
            <>
              <h4>Topics</h4>
              <ul class="plain topic-picks">
                {preview.topics.map((t) => (
                  <li key={t.name}>
                    <label dir="auto">
                      <input type="checkbox" disabled={t.exists} checked={t.exists || !!topicOn[t.name]}
                        onChange={(e) => setTopicOn({ ...topicOn, [t.name]: (e.target as HTMLInputElement).checked })} />
                      <span>
                        {t.week ? <span class="muted small">week {t.week} · </span> : null}{t.name}
                        {t.exists && <span class="muted small"> (already tracked)</span>}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
          {err && <p class="error small" role="alert">{err}</p>}
          <div class="row">
            <button class="primary" disabled={busy || (!chosen && !newTopics) || !preview.course.name.trim()} onClick={apply}>
              {busy ? 'Importing…' : `Import ${chosen} item${chosen === 1 ? '' : 's'} and ${newTopics} topic${newTopics === 1 ? '' : 's'}`}
            </button>
            <button onClick={() => setPreview(null)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
