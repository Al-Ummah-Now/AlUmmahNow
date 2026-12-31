/**
 * What the kids check asks the model for, and how its reply is taken. The job (job.ts) decides what happens when a
 * reply is no answer: a KidsAnswerError is that, anything else thrown is an outage.
 */
import { KIDS_ANSWER_FORMAT, KidsAnswerError, parseKidsAnswer, type KidsAnswer } from '@al-ummah/shared-types';
import { chatContent, finishOf, SCHEMA_NOT_MET } from '../text-check/reply';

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

export function asKidsAnswerError(error: unknown): unknown {
  return error instanceof Error && SCHEMA_NOT_MET.test(error.message) ? new KidsAnswerError('Kids check: the model could not give the answer in the form asked for') : error;
}

/** A reply that was cut off, refused or filtered is not read at all, however whole it looks. */
export function readKidsReply(reply: unknown): KidsAnswer {
  const finish = finishOf(reply);
  if (finish !== undefined && finish !== 'stop') throw new KidsAnswerError('Kids check: the model did not finish its answer');
  return parseKidsAnswer(chatContent(reply));
}
