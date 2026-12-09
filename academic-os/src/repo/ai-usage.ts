import { newId, type Db } from '../db';
import { AiError } from '../ai/claude';
import type { AiService } from '../ai/service';
import { localDate } from '../domain/time';
import { HttpError } from './util';

/** Each Claude request is paid: cap them per user per local day (quizzes and imports together). */
export const DAILY_AI_LIMIT = 20;

/**
 * Checks the daily cap, records the call (attempts count, since a failed call is billed too),
 * runs it, and maps model failures to errors with a message for the user.
 */
export async function withAi<T>(
  db: Db, userId: string, ai: AiService | null, kind: 'quiz' | 'syllabus', tz: string, now: string,
  run: (ai: AiService) => Promise<T>,
): Promise<T> {
  if (!ai) throw new HttpError(503, 'ai_not_configured', 'This needs an Anthropic API key on the server (ANTHROPIC_API_KEY).');
  const today = localDate(now, tz);
  // Two days back covers every time zone's "today"; the local-date filter does the rest.
  const recent = await db.prepare('SELECT created_at FROM ai_calls WHERE user_id = ? AND created_at > ?')
    .bind(userId, new Date(Date.parse(now) - 2 * 86_400_000).toISOString()).all<{ created_at: string }>();
  if (recent.results.filter((r) => localDate(r.created_at, tz) === today).length >= DAILY_AI_LIMIT) {
    throw new HttpError(429, 'daily_limit', `You can use Claude ${DAILY_AI_LIMIT} times a day (quizzes and imports). Try again tomorrow.`);
  }
  await db.batch([
    db.prepare('INSERT INTO ai_calls (id, user_id, kind, created_at) VALUES (?, ?, ?, ?)').bind(newId(), userId, kind, now),
    db.prepare('DELETE FROM ai_calls WHERE user_id = ? AND created_at < ?')
      .bind(userId, new Date(Date.parse(now) - 7 * 86_400_000).toISOString()),
  ]);
  try {
    return await run(ai);
  } catch (e) {
    if (e instanceof AiError) throw new HttpError(e.reason === 'unavailable' ? 503 : 422, e.reason, e.message);
    throw e;
  }
}
