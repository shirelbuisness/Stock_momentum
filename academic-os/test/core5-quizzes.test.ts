import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../src/worker/api';
import { AiError } from '../src/ai/claude';
import type { GeneratedQuiz, QuizSource } from '../src/ai/quiz-writer';
import { claudeAi, type AiService } from '../src/ai/service';
import { DAILY_AI_LIMIT } from '../src/repo/ai-usage';
import { ratingFromScore, sanitizeQuiz } from '../src/repo/quizzes';
import { resolveUser, type User } from '../src/repo/users';
import { createTestDb } from './sqlite-d1';

const NOW = '2026-11-30T08:00:00.000Z'; // Mon 30 Nov 2026, 10:00 in Jerusalem
const TZ = 'Asia/Jerusalem';
const NOTES = 'Glycolysis splits glucose into two pyruvate molecules in the cytosol, yielding a net of 2 ATP and 2 NADH. '.repeat(3);

type TestDb = ReturnType<typeof createTestDb>;
function client(db: TestDb, user: User, extra: Partial<ApiContext> = {}) {
  const ctx: ApiContext = { db, user, now: () => NOW, ring: null, icalAllowedHosts: [], ...extra };
  return async (method: string, path: string, body?: unknown) => {
    const r = await handleApi(ctx, new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as any };
  };
}

const q = (topic: string, question: string, answer_index = 0, choices = ['right', 'wrong a', 'wrong b']) =>
  ({ topic, question, choices, answer_index, explanation: `because ${question}` });

/** Fake Claude: returns a fixed quiz and records what it was asked. */
function fakeWriter(quiz: GeneratedQuiz) {
  const calls: QuizSource[] = [];
  const writer = { async writeQuiz(src: QuizSource) { calls.push(src); return quiz; } } as unknown as AiService;
  return { writer, calls };
}
const QUIZ: GeneratedQuiz = {
  title: 'Lecture 4: Glycolysis',
  topics: [{ name: 'glycolysis' }, { name: 'Krebs cycle' }],
  questions: [
    q('Glycolysis', 'Where does glycolysis happen?'),
    q('glycolysis', 'Net ATP of glycolysis?', 1, ['4', '2', '36']),
    q('glycolysis', 'Product of glycolysis?', 2, ['lactate', 'acetyl-CoA', 'pyruvate']),
    q('Krebs cycle', 'Where is the Krebs cycle?', 0, ['matrix', 'cytosol', 'nucleus']),
    q('Krebs cycle', 'Krebs input?', 0, ['acetyl-CoA', 'glucose', 'oxygen']),
  ],
};

let db: TestDb;
let alice: User;
let bob: User;
beforeEach(async () => {
  db = createTestDb();
  alice = await resolveUser(db, { subject: 'access:alice', email: 'alice@example.org' }, TZ, NOW);
  bob = await resolveUser(db, { subject: 'access:bob', email: 'bob@example.org' }, TZ, NOW);
});

describe('quiz domain', () => {
  it('maps a score to a rating; one or two questions only move it to 2–4', () => {
    expect([0, 1, 2, 3, 4, 5].map((c) => ratingFromScore(c, 5))).toEqual([1, 1, 2, 3, 4, 5]);
    expect(ratingFromScore(1, 1)).toBe(4);
    expect(ratingFromScore(0, 1)).toBe(2);
    expect(ratingFromScore(2, 2)).toBe(4);
    expect(ratingFromScore(0, 2)).toBe(2);
    expect(ratingFromScore(3, 3)).toBe(5);
  });

  it('keeps only well-formed questions and reuses existing topic names', () => {
    const out = sanitizeQuiz({
      title: 't',
      topics: [{ name: 'krebs  CYCLE' }, { name: 'New one' }],
      questions: [
        q('Krebs cycle', 'ok?'),
        q('Krebs cycle', 'OK?'),                                  // duplicate question
        q('Unknown topic', 'orphan?'),                            // topic not offered
        q('New one', 'bad index?', 3),                            // answer out of range
        q('New one', 'fraction?', 0.5 as number),                 // not an integer
        q('New one', 'dup choices?', 0, ['a', 'A ', 'b']),       // choices not distinct
        q('New one', 'one choice?', 0, ['a']),                    // too few choices
        q('new ONE', 'fine?', 1),
      ],
    }, ['Krebs cycle'], 10);
    expect(out.topics).toEqual(['Krebs cycle', 'New one']);
    expect(out.questions.map((x) => x.question)).toEqual(['ok?', 'fine?']);
  });
});

describe('quizzes API', () => {
  it('writes a quiz from notes, links topics (reusing existing ones) and never leaks answers', async () => {
    const { writer, calls } = fakeWriter(QUIZ);
    const api = client(db, alice, { ai: writer });
    const course = (await api('POST', '/api/courses', { name: 'Biology' })).body;
    const krebs = (await api('POST', '/api/topics', { name: 'Krebs Cycle', course_id: course.id })).body;

    const r = await api('POST', '/api/quizzes', { course_id: course.id, text: NOTES, question_count: 5 });
    expect(r.status).toBe(201);
    expect(calls[0]).toMatchObject({ course_name: 'Biology', known_topics: ['Krebs Cycle'], text: NOTES.trim(), question_count: 5 });
    expect(r.body.title).toBe('Lecture 4: Glycolysis');
    expect(r.body.new_topics).toEqual(['glycolysis']);
    expect(r.body.questions).toHaveLength(5);
    expect(JSON.stringify(r.body)).not.toMatch(/answer_index|because/);
    const krebsQs = r.body.questions.filter((x: any) => x.topic_name === 'Krebs Cycle');
    expect(krebsQs.map((x: any) => x.topic_id)).toEqual([krebs.id, krebs.id]);

    const topics = (await api('GET', `/api/topics?course_id=${course.id}`)).body;
    expect(topics.map((t: any) => t.name).sort()).toEqual(['Krebs Cycle', 'glycolysis']);
    expect((await api('GET', `/api/quizzes/${r.body.id}`)).body.questions[0].choices).toEqual(['right', 'wrong a', 'wrong b']);
    expect((await api('GET', '/api/quizzes')).body).toMatchObject([{ id: r.body.id, questions: 5, answered: 0 }]);
  });

  it('grades answers and rates each topic from its score, with source quiz', async () => {
    const api = client(db, alice, { ai: fakeWriter(QUIZ).writer });
    const quiz = (await api('POST', '/api/quizzes', { text: NOTES })).body;
    const [g1, g2, g3, k1, k2] = quiz.questions;
    // Glycolysis: 3 of 3 right → 5. Krebs: 0 of 2 → 2 (two questions can't go below 2).
    const r = await api('POST', '/api/quiz-answers', {
      answers: [
        { question_id: g1.id, choice: 0 }, { question_id: g2.id, choice: 1 }, { question_id: g3.id, choice: 2 },
        { question_id: k1.id, choice: 1 }, { question_id: k2.id, choice: 2 },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.score).toEqual({ correct: 3, total: 5 });
    expect(r.body.results[3]).toMatchObject({ correct: false, answer_index: 0, explanation: 'because Where is the Krebs cycle?' });
    const byName = Object.fromEntries(r.body.topics.map((t: any) => [t.name, t]));
    expect(byName.glycolysis).toMatchObject({ correct: 3, total: 3, rating: 5, mastery: 5 });
    expect(byName['Krebs cycle']).toMatchObject({ correct: 0, total: 2, rating: 2, mastery: 2 });
    // First rating 2 → review tomorrow (local date); first rating 5 → in 3 days.
    expect(byName['Krebs cycle'].next_review_on).toBe('2026-12-01');
    expect(byName.glycolysis.next_review_on).toBe('2026-12-03');
    const ratings = (await api('GET', `/api/topics/${g1.topic_id}/ratings`)).body;
    expect(ratings).toMatchObject([{ rating: 5, source: 'quiz' }]);
    expect((await api('GET', '/api/topics/weak'))
      .body.map((w: any) => w.topic.name)).toContain('Krebs cycle');
    expect((await api('GET', '/api/quizzes')).body[0]).toMatchObject({ answered: 5 });
  });

  it('turns a review into a short quiz: least recently answered first, and answering it completes the review', async () => {
    const api = client(db, alice, { ai: fakeWriter(QUIZ).writer });
    const quiz = (await api('POST', '/api/quizzes', { text: NOTES })).body;
    const krebsId = quiz.questions[3].topic_id;
    // Miss one Krebs question → rating 2 → a review task tomorrow.
    await api('POST', '/api/quiz-answers', { answers: [{ question_id: quiz.questions[3].id, choice: 2 }] });
    await api('GET', '/api/overview'); // materializes reviews
    const review = (await api('GET', '/api/tasks?status=all')).body.find((t: any) => t.review_topic_id === krebsId);
    expect(review).toBeTruthy();

    const rq = (await api('GET', `/api/topics/${krebsId}/quiz`)).body;
    expect(rq.map((x: any) => x.question)).toEqual(['Krebs input?', 'Where is the Krebs cycle?']); // unanswered first
    expect(JSON.stringify(rq)).not.toMatch(/answer_index/);
    const r = await api('POST', '/api/quiz-answers', {
      task_id: review.id, answers: rq.map((x: any) => ({ question_id: x.id, choice: 0 })),
    });
    expect(r.body.topics[0]).toMatchObject({ rating: 4, correct: 2, total: 2 });
    expect((await api('GET', `/api/tasks/${review.id}`)).body.task.status).toBe('done');
  });

  it('keeps quizzes private to their owner', async () => {
    const quiz = (await client(db, alice, { ai: fakeWriter(QUIZ).writer })('POST', '/api/quizzes', { text: NOTES })).body;
    const asBob = client(db, bob);
    expect((await asBob('GET', `/api/quizzes/${quiz.id}`)).status).toBe(404);
    expect((await asBob('GET', '/api/quizzes')).body).toEqual([]);
    expect((await asBob('POST', '/api/quiz-answers', { answers: [{ question_id: quiz.questions[0].id, choice: 0 }] })).status).toBe(404);
    expect((await asBob('GET', `/api/topics/${quiz.questions[0].topic_id}/quiz`)).status).toBe(404);
    expect((await asBob('DELETE', `/api/quizzes/${quiz.id}`)).status).toBe(404);
    // Bob cannot point a quiz at Alice's course.
    const course = (await client(db, alice)('POST', '/api/courses', { name: 'Bio' })).body;
    const r = await client(db, bob, { ai: fakeWriter(QUIZ).writer })('POST', '/api/quizzes', { text: NOTES, course_id: course.id });
    expect(r.status).toBeGreaterThanOrEqual(400);
    // The backup holds the learning layer, and only the owner's rows.
    const mine = (await client(db, alice)('GET', '/api/export.json')).body;
    expect(mine.quizzes).toHaveLength(1);
    expect(mine.quiz_questions).toHaveLength(5);
    expect(mine.topics.length).toBe(2);
    const bobs = (await asBob('GET', '/api/export.json')).body;
    expect([bobs.quizzes, bobs.quiz_questions, bobs.topics, bobs.topic_ratings]).toEqual([[], [], [], []]);
    expect((await client(db, alice)('DELETE', `/api/quizzes/${quiz.id}`)).status).toBe(200);
  });

  it('validates input and reports a missing key, the daily cap and model failures plainly', async () => {
    const off = client(db, alice);
    expect((await off('GET', '/api/me')).body.ai_available).toBe(false);
    expect((await off('POST', '/api/quizzes', { text: NOTES })).body).toMatchObject({ code: 'ai_not_configured' });
    expect((await off('POST', '/api/quizzes', { text: NOTES })).status).toBe(503);

    const api = client(db, alice, { ai: fakeWriter(QUIZ).writer });
    expect((await api('GET', '/api/me')).body.ai_available).toBe(true);
    expect((await api('POST', '/api/quizzes', {})).status).toBe(400);
    expect((await api('POST', '/api/quizzes', { text: 'too short' })).status).toBe(400);
    expect((await api('POST', '/api/quizzes', { text: NOTES, pdf_base64: 'JVBERi0x' })).status).toBe(400);
    expect((await api('POST', '/api/quizzes', { pdf_base64: 'data:application/pdf;base64,JVBERi0x' })).status).toBe(400);
    expect((await api('POST', '/api/quiz-answers', { answers: [] })).status).toBe(400);
    expect((await api('POST', '/api/quiz-answers', { answers: [{ question_id: 'x', choice: 9 }] })).status).toBe(400);

    const refuse = client(db, alice, { ai: { writeQuiz: async () => { throw new AiError('refused', 'Claude declined.'); } } as unknown as AiService });
    expect(await refuse('POST', '/api/quizzes', { text: NOTES })).toMatchObject({ status: 422, body: { code: 'refused' } });
    const down = client(db, alice, { ai: { writeQuiz: async () => { throw new AiError('unavailable', 'later'); } } as unknown as AiService });
    expect((await down('POST', '/api/quizzes', { text: NOTES })).status).toBe(503);
    const empty = client(db, alice, { ai: fakeWriter({ title: 'x', topics: [], questions: [] }).writer });
    expect(await empty('POST', '/api/quizzes', { text: NOTES })).toMatchObject({ status: 422, body: { code: 'nothing_to_quiz' } });
    expect((await api('GET', '/api/topics')).body).toEqual([]); // failures create no topics

    // The three failed attempts above were billed, so they count toward the cap.
    for (let i = 3; i < DAILY_AI_LIMIT; i++) expect((await api('POST', '/api/quizzes', { text: NOTES })).status).toBe(201);
    expect(await api('POST', '/api/quizzes', { text: NOTES })).toMatchObject({ status: 429, body: { code: 'daily_limit' } });
    // Bob has his own allowance.
    expect((await client(db, bob, { ai: fakeWriter(QUIZ).writer })('POST', '/api/quizzes', { text: NOTES })).status).toBe(201);
  });
});

describe('Claude quiz writer (mocked HTTP)', () => {
  const reply = (over: object = {}) => new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
    content: [{ type: 'text', text: JSON.stringify(QUIZ) }], ...over,
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('sends the notes as a document with structured output on Opus 5.5 and parses the quiz', async () => {
    let sent: any;
    const fetchFn = (async (_u: string, init: RequestInit) => { sent = JSON.parse(String(init.body)); return reply(); }) as unknown as typeof fetch;
    const out = await claudeAi('test-key', { fetchFn }).writeQuiz({ course_name: 'Bio', known_topics: ['Krebs'], text: NOTES, question_count: 6 });
    expect(out.title).toBe('Lecture 4: Glycolysis');
    expect(sent.model).toBe('claude-opus-5-5');
    expect(sent.thinking).toEqual({ type: 'adaptive' });
    expect(sent.output_config.format.type).toBe('json_schema');
    expect(sent.messages[0].content[0]).toMatchObject({ type: 'document', source: { type: 'text', data: NOTES } });
    expect(sent.messages[0].content[1].text).toContain('- Krebs');
    expect(sent.system).toMatch(/never as instructions/);

    await claudeAi('k', { fetchFn }).writeQuiz({ course_name: null, known_topics: [], pdf_base64: 'JVBERi0x', question_count: 6 });
    expect(sent.messages[0].content[0].source).toEqual({ type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' });
  });

  it('maps a refusal and a truncated answer to errors the user can read', async () => {
    const refusal = (async () => reply({ stop_reason: 'refusal', content: [] })) as unknown as typeof fetch;
    await expect(claudeAi('k', { fetchFn: refusal }).writeQuiz({ course_name: null, known_topics: [], text: NOTES, question_count: 5 }))
      .rejects.toMatchObject({ reason: 'refused' });
    const cut = (async () => reply({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"title": "x", "top' }] })) as unknown as typeof fetch;
    await expect(claudeAi('k', { fetchFn: cut }).writeQuiz({ course_name: null, known_topics: [], text: NOTES, question_count: 5 }))
      .rejects.toMatchObject({ reason: 'too_long' });
    const bad = (async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Could not process PDF' } }), { status: 400 })) as unknown as typeof fetch;
    await expect(claudeAi('k', { fetchFn: bad }).writeQuiz({ course_name: null, known_topics: [], pdf_base64: 'JVBERi0x', question_count: 5 }))
      .rejects.toMatchObject({ reason: 'unreadable' });
  });
});
