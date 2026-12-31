/**
 * A chat model's reply: its content, how it looked when it could not be read, and how a question is put again. The log
 * gets sizes and kinds only, never a word of the reply or of what was asked.
 */
import { UnreadableAnswer } from './rules';

/** The text of a chat model's answer (Workers AI: `response`, or OpenAI-style `choices`). */
export function chatContent(result: unknown): unknown {
  const r = result as { response?: unknown; choices?: Array<{ message?: { content?: unknown } }> } | null;
  return r?.choices?.[0]?.message?.content ?? r?.response ?? result;
}

export function finishOf(reply: unknown): string | undefined {
  const reason = (reply as { choices?: Array<{ finish_reason?: unknown }> } | null)?.choices?.[0]?.finish_reason;
  return typeof reason === 'string' ? reason : undefined;
}

export interface ReplyShape {
  /** `length`: cut off at the limit */
  finish: string;
  kind: 'text' | 'object' | 'none';
  /** `broken`: it begins as JSON and is not; `json`: it is, without what was asked for */
  json: 'none' | 'broken' | 'json';
  length: number;
  /** Tokens written. Not named so: the logger takes a `tokens` for a secret */
  outputUnits: number | null;
  starts: string;
  ends: string;
}

const characterClass = (c: string | undefined) => (!c ? 'nothing' : c === '{' || c === '}' ? 'brace' : c === '`' ? 'fence' : /\p{L}/u.test(c) ? 'letter' : /\p{N}/u.test(c) ? 'digit' : 'other');

function jsonOf(text: string): ReplyShape['json'] {
  const start = text.indexOf('{');
  if (start < 0) return 'none';
  try {
    JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
    return 'json';
  } catch {
    return 'broken';
  }
}

/** What a reply that could not be read looked like, for the log: sizes and kinds only, never a word of it. */
export function replyShape(reply: unknown): ReplyShape {
  const content = chatContent(reply);
  const text = typeof content === 'string' ? content.trim() : '';
  const finish = finishOf(reply);
  const tokens = (reply as { usage?: { completion_tokens?: unknown } } | null)?.usage?.completion_tokens;
  const kind = typeof content === 'string' ? 'text' : content && content !== reply ? 'object' : 'none';
  return {
    finish: finish === undefined ? 'none' : /^[a-z_]{1,20}$/.test(finish) ? finish : 'other',
    kind,
    json: kind === 'object' ? 'json' : jsonOf(text),
    length: typeof content === 'string' ? content.length : 0,
    outputUnits: typeof tokens === 'number' ? tokens : null,
    starts: characterClass([...text.slice(0, 2)][0]),
    ends: characterClass([...text.slice(-2)].at(-1)),
  };
}

/** Reads a reply with `parse`; one that cannot be read says what it looked like. */
export function readReply<T>(reply: unknown, parse: (content: unknown) => T): T {
  try {
    return parse(chatContent(reply));
  } catch (error) {
    if (error instanceof UnreadableAnswer) error.shape ??= replyShape(reply);
    throw error;
  }
}

/** For a log line: what the reply behind this error looked like, when that is why it failed. */
export const shapeIn = (error: unknown): { reply?: ReplyShape } => (error instanceof UnreadableAnswer && error.shape ? { reply: error.shape } : {});

/** Workers AI throws this when the model could not write what the schema asks for: an answer that is none, not an outage. */
export const SCHEMA_NOT_MET = /JSON Mode couldn.t be met/i;

/** Models known to write to a schema here. Any other one is asked in words only: it might refuse the whole request. */
const WRITES_TO_SCHEMA: ReadonlySet<string> = new Set(['@cf/google/gemma-4-26b-a4b-it']);

/**
 * How a question is put. The first time for the model's one best answer; again after an unreadable one it is drawn
 * differently, since the same question asked the same way gives the same reply, on every try of the check.
 */
export const askedHow = (model: string, format: unknown, again: boolean): Record<string, unknown> => ({
  ...(format && WRITES_TO_SCHEMA.has(model) ? { response_format: format } : {}),
  ...(again ? { temperature: 0.4, seed: 1 + Math.floor(Math.random() * 1_000_000) } : { temperature: 0 }),
  chat_template_kwargs: { enable_thinking: false },
});
