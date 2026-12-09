import Anthropic from '@anthropic-ai/sdk';
import { writeQuiz, type GeneratedQuiz, type QuizSource } from './quiz-writer';
import { readSyllabus, type ExtractedSemester, type SyllabusSource } from './syllabus-reader';

/** Everything the app asks Claude to do. Tests pass a fake; production uses claudeAi(). */
export interface AiService {
  writeQuiz(src: QuizSource): Promise<GeneratedQuiz>;
  readSyllabus(src: SyllabusSource): Promise<ExtractedSemester>;
}

/**
 * The production service. `apiKey` is the Worker secret ANTHROPIC_API_KEY; `baseURL` is an
 * optional gateway (e.g. Cloudflare AI Gateway) in front of the Anthropic API.
 */
export function claudeAi(apiKey: string, opts: { fetchFn?: typeof fetch; baseURL?: string } = {}): AiService {
  const client = new Anthropic({
    apiKey, maxRetries: 2, ...(opts.fetchFn ? { fetch: opts.fetchFn } : {}), ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
  });
  return { writeQuiz: (src) => writeQuiz(client, src), readSyllabus: (src) => readSyllabus(client, src) };
}

