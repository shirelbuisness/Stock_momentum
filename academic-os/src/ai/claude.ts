import Anthropic from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';

/** Opus: a wrong answer key or a wrong exam date costs the student more than the call does. */
export const CLAUDE_MODEL = 'claude-opus-5-5';

export type ClaudeClient = Anthropic;

/** Claude could not produce a usable result. `message` is written for the user. */
export class AiError extends Error {
  constructor(readonly reason: 'refused' | 'too_long' | 'unreadable' | 'unavailable', message: string) {
    super(message);
  }
}

/** The user's file or pasted text, as a document block. */
export function notesDocument(src: { text?: string; pdf_base64?: string }, title: string): Anthropic.ContentBlockParam {
  return src.pdf_base64
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: src.pdf_base64 }, title }
    : { type: 'document', source: { type: 'text', media_type: 'text/plain', data: src.text ?? '' }, title };
}

/**
 * One request with JSON-schema output, mapped to AiError on every failure. Uses create, not
 * parse: parse throws on a truncated reply, which must be reported as "too long", not as an outage.
 */
export async function structuredCall<T>(client: ClaudeClient, req: {
  system: string; content: Anthropic.ContentBlockParam[];
  schema: Parameters<typeof jsonSchemaOutputFormat>[0]; guard: (x: unknown) => x is T; what: string;
}): Promise<T> {
  let res;
  try {
    res = await client.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      system: req.system,
      messages: [{ role: 'user', content: req.content }],
      output_config: { format: jsonSchemaOutputFormat(req.schema) },
    });
  } catch (e) {
    if (e instanceof Anthropic.BadRequestError && /too long|too many|exceed/i.test(e.message)) {
      throw new AiError('too_long', 'This file is too long for one request. Upload a shorter part.');
    }
    if (e instanceof Anthropic.BadRequestError) {
      throw new AiError('unreadable', 'Claude could not read this file. Try pasting the text instead.');
    }
    throw new AiError('unavailable', 'Claude is unavailable right now. Try again in a few minutes.');
  }
  if (res.stop_reason === 'refusal') throw new AiError('refused', `Claude declined to write a ${req.what} from this file.`);
  if (res.stop_reason === 'max_tokens') {
    throw new AiError('too_long', `The ${req.what} came back incomplete. Try a shorter part of the file.`);
  }
  const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { /* handled below */ }
  if (!req.guard(parsed)) throw new AiError('unavailable', `Claude returned the ${req.what} in an unexpected format. Try again.`);
  return parsed;
}
