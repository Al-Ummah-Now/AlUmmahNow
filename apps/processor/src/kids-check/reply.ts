/**
 * What the kids check asks the model for, and how its reply is taken. The job (job.ts) decides what happens when a
 * reply is no answer: a KidsAnswerError is that, anything else thrown is an outage.
 */
import { KIDS_ANSWER_FORMAT, KidsAnswerError, parseKidsAnswer, type KidsAnswer } from '@al-ummah/shared-types';
import { chatContent } from '../moderation/ai';

/** Every quote at its longest in Arabic fits, with room to spare. */
export const KIDS_MAX_OUTPUT_TOKENS = 1_000;

/**
 * The first try is the model's one best answer. The same question asked the same way gives the same reply, so each
 * later try is drawn differently: a little freedom, with its own seed.
 */
export function kidsModelInput(system: string, content: unknown[], attempt: number): Record<string, unknown> {
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content },
    ],
    response_format: KIDS_ANSWER_FORMAT,
    max_tokens: KIDS_MAX_OUTPUT_TOKENS,
    ...(attempt > 1 ? { temperature: 0.4, seed: attempt } : { temperature: 0 }),
    chat_template_kwargs: { enable_thinking: false },
  };
}

/** Workers AI throws this when the model could not write what the schema asks for: an answer that is none, not an outage. */
const SCHEMA_NOT_MET = /JSON Mode couldn.t be met/i;

export function asKidsAnswerError(error: unknown): unknown {
  return error instanceof Error && SCHEMA_NOT_MET.test(error.message) ? new KidsAnswerError('Kids check: the model could not give the answer in the form asked for') : error;
}

function finishOf(reply: unknown): string | undefined {
  const reason = (reply as { choices?: Array<{ finish_reason?: unknown }> } | null)?.choices?.[0]?.finish_reason;
  return typeof reason === 'string' ? reason : undefined;
}

/** A reply that was cut off, refused or filtered is not read at all, however whole it looks. */
export function readKidsReply(reply: unknown): KidsAnswer {
  const finish = finishOf(reply);
  if (finish !== undefined && finish !== 'stop') throw new KidsAnswerError('Kids check: the model did not finish its answer');
  return parseKidsAnswer(chatContent(reply));
}

export interface KidsReplyShape {
  finish: string;
  kind: 'text' | 'object' | 'none';
  length: number;
  tokens: number | null;
  starts: string;
  ends: string;
}

const characterClass = (c: string | undefined) => (!c ? 'nothing' : c === '{' || c === '}' ? 'brace' : c === '`' ? 'fence' : /\p{L}/u.test(c) ? 'letter' : /\p{N}/u.test(c) ? 'digit' : 'other');

/** What a reply that could not be read looked like, for the log: sizes and kinds only, never a word of it. */
export function kidsReplyShape(reply: unknown): KidsReplyShape {
  const content = chatContent(reply);
  const text = typeof content === 'string' ? content.trim() : '';
  const finish = finishOf(reply);
  const tokens = (reply as { usage?: { completion_tokens?: unknown } } | null)?.usage?.completion_tokens;
  return {
    finish: finish === undefined ? 'none' : /^[a-z_]{1,20}$/.test(finish) ? finish : 'other',
    kind: typeof content === 'string' ? 'text' : content && content !== reply ? 'object' : 'none',
    length: typeof content === 'string' ? content.length : 0,
    tokens: typeof tokens === 'number' ? tokens : null,
    starts: characterClass([...text.slice(0, 2)][0]),
    ends: characterClass([...text.slice(-2)].at(-1)),
  };
}
