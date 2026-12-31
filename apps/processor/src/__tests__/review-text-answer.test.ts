/**
 * How the text model is asked, and what happens when its reply cannot be read: the real provider with a stub for the AI
 * binding. Nothing here calls a model.
 */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_VIDEO_REVIEW_SETTINGS } from '@al-ummah/shared-types';
import { WorkersAiModerationProvider, type AiRunner } from '../review/provider';
import { judgeWritten, LOOK_TOKENS } from '../text-check/judge';
import { readReply, replyShape, shapeIn } from '../text-check/reply';
import { parseTextPolicy, TEXT_CATEGORIES, TEXT_POLICY_FORMAT, textLookFormat, UnreadableAnswer } from '../text-check/rules';
import { askHere } from '../moderation/written';
import { firstAnswer } from './text-check-answers';

const { models } = DEFAULT_VIDEO_REVIEW_SETTINGS;
const SAID = 'كلمات لا تظهر في السجل';
const whole = JSON.stringify(firstAnswer({ harassment: 0.7 }, { harassment: SAID }));
/** As a model writes it when it copies words that hold a quotation mark, and when it closes a bracket too many */
const BROKEN = [whole.replace(SAID, `"${SAID}"`), whole.replace(`${SAID}"`, `${SAID}"}`)];
const reply = (content: unknown, finish = 'stop') => ({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 900, completion_tokens: 321 } });

function providerFor(replies: Array<unknown>, over: Partial<typeof models> = {}) {
  const asked: Array<Record<string, any>> = [];
  const ai: AiRunner = {
    run: async (_model, input) => {
      asked.push(input);
      const next = replies.length > 1 ? replies.shift() : replies[0];
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const env = process.env as Record<string, string | undefined>;
  const kept = { NODE_ENV: env.NODE_ENV, CI: env.CI, E2E_ENV: env.E2E_ENV };
  env.NODE_ENV = 'development';
  delete env.CI;
  delete env.E2E_ENV;
  try {
    return { asked, ai, provider: new WorkersAiModerationProvider(ai, { ...models, ...over }, {}) };
  } finally {
    for (const [k, v] of Object.entries(kept)) if (v === undefined) delete env[k];
      else env[k] = v;
  }
}
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('it was read'); }, (error: unknown) => error as UnreadableAnswer);

describe('how the text model is asked', () => {
  it('for an answer in a form the provider enforces, and again in another way when it cannot be read', async () => {
    const t = providerFor([reply(BROKEN[0]), reply(whole)]);
    expect((await t.provider.policyText('text', undefined, [])).scores.harassment).toBe(0.7);
    const [first, second] = t.asked;
    expect(first).toMatchObject({ temperature: 0, response_format: TEXT_POLICY_FORMAT, max_completion_tokens: LOOK_TOKENS.policy });
    expect(first).not.toHaveProperty('seed');
    // The same question asked the same way gives the same reply
    expect(second).toMatchObject({ temperature: 0.4, seed: expect.any(Number), response_format: TEXT_POLICY_FORMAT, messages: first!.messages });
  });

  it('the second look too, for what it is asked about', async () => {
    const answer = reply(JSON.stringify({ verdicts: { harassment: { violates: false, score: 0, quote: '', rationale: '' } } }));
    const t = providerFor([reply(''), answer]);
    expect((await t.provider.confirmText({ text: 'text', categories: ['harassment'] }, [])).harassment!.violates).toBe(false);
    expect(t.asked.map((a) => [a.temperature, a.response_format])).toEqual([[0, textLookFormat(['harassment'])], [0.4, textLookFormat(['harassment'])]]);
  });

  it('AI moderation asks the same way', async () => {
    const t = providerFor([reply(BROKEN[1]), reply(JSON.stringify(firstAnswer()))]);
    const ctx = { ai: t.ai, usage: [], spent: 0 } as never;
    expect(await judgeWritten(askHere(ctx), { text: 'text' }, () => 0.15)).toEqual({ found: [], cleared: [] });
    expect(t.asked.map((a) => [a.temperature, a.response_format])).toEqual([[0, TEXT_POLICY_FORMAT], [0.4, TEXT_POLICY_FORMAT]]);
  });

  it('the second look at a message, which may say "unsure", is asked in words', async () => {
    const verdict = (over: object) => ({ violates: false, score: 0, ...over });
    const t = providerFor([reply(JSON.stringify(firstAnswer({ harassment: 0.7 }))), reply('no'), reply(JSON.stringify({ verdicts: { harassment: verdict({}), hate: verdict({}), child_safety: verdict({ violates: 'unsure' }) } }))]);
    const judged = await judgeWritten(askHere({ ai: t.ai, usage: [], spent: 0 } as never), { text: 'text', message: true }, () => 0.15);
    expect(judged.found.map((f) => [f.category, f.confirmed])).toEqual([['child_safety', false]]);
    expect(t.asked.map((a) => [a.temperature, 'response_format' in a])).toEqual([[0, true], [0, false], [0.4, false]]);
  });

  it('a model not known to write to a schema is asked in words only', async () => {
    const t = providerFor([reply(whole)], { textPolicy: '@cf/other/model' });
    await t.provider.policyText('text', undefined, []);
    expect(t.asked[0]).not.toHaveProperty('response_format');
  });

  it('the schemas ask for what the parsers read', () => {
    const { scores, quotes } = (TEXT_POLICY_FORMAT.json_schema.schema.properties as Record<string, { required: string[] }>);
    expect(scores!.required).toHaveLength(TEXT_CATEGORIES.length);
    expect(quotes!.required).toEqual(scores!.required);
    // A quote is asked for each time: an empty one is none
    const read = parseTextPolicy({ scores: Object.fromEntries(scores!.required.map((c) => [c, 0])), quotes: Object.fromEntries(quotes!.required.map((c) => [c, ''])), rationale: '' });
    expect([Object.keys(read.scores).sort(), read.quotes]).toEqual([[...TEXT_CATEGORIES].sort(), undefined]);
    const look = textLookFormat(['S4', 'S1']).json_schema.schema.properties as Record<string, { required: string[] }>;
    expect(look.verdicts!.required).toEqual(['child_safety', 'violent_crime']);
  });
});

describe('a reply that cannot be read', () => {
  it.each([
    ['a quotation mark in the quote', reply(BROKEN[0]), { finish: 'stop', kind: 'text', json: 'broken', ends: 'brace' }],
    ['a bracket too many', reply(BROKEN[1]), { finish: 'stop', kind: 'text', json: 'broken' }],
    ['cut off', reply(whole.slice(0, -40), 'length'), { finish: 'length', kind: 'text', json: 'broken' }],
    ['empty', reply(''), { finish: 'stop', kind: 'text', json: 'none', length: 0, starts: 'nothing' }],
    ['no content at all', reply(null), { finish: 'stop', kind: 'none', json: 'none' }],
    ['words only', reply(SAID), { finish: 'stop', kind: 'text', json: 'none', starts: 'letter' }],
    ['JSON without the scores', reply(`{"note":"${SAID}"}`), { finish: 'stop', kind: 'text', json: 'json' }],
  ])('is an error on both tries, never an answer, and says what it looked like: %s', async (_name, broken, shape) => {
    const t = providerFor([broken]);
    const error = await failure(t.provider.policyText(SAID, undefined, []));
    expect(t.asked).toHaveLength(2);
    expect(error).toBeInstanceOf(UnreadableAnswer);
    expect(error.message).toBe('Text check returned an unreadable verdict');
    expect(shapeIn(error).reply).toMatchObject({ ...shape, outputUnits: 321 });
    // Not a word of the text or of the reply
    expect(JSON.stringify(shapeIn(error))).not.toMatch(/[\u0600-\u06ff]/);
  });

  it('a form the model could not keep to is no outage: it is asked again, then unreadable', async () => {
    const t = providerFor([new Error("5025: JSON Mode couldn't be met")]);
    expect(await failure(t.provider.policyText('text', undefined, []))).toBeInstanceOf(UnreadableAnswer);
    expect(t.asked).toHaveLength(2);
  });

  it('an outage is not asked again here, and has no shape', async () => {
    const t = providerFor([new Error('3040: capacity')]);
    const error = await failure(t.provider.policyText('text', undefined, []));
    expect([t.asked.length, error instanceof UnreadableAnswer, shapeIn(error)]).toEqual([1, false, {}]);
  });

  it('a readable reply is handed on as it is', () => {
    expect(readReply(reply(whole), parseTextPolicy).quotes).toEqual({ harassment: SAID });
    expect(replyShape(reply({ scores: {} }))).toMatchObject({ kind: 'object', json: 'json' });
  });
});

it('the logger keeps the shape as it is', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  createLogger('processor-test', { logLevel: 'warn' }).warn('x', { reply: replyShape(reply(BROKEN[0])) });
  expect(warn.mock.calls[0]![0]).toMatchObject({ reply: { finish: 'stop', json: 'broken', outputUnits: 321 } });
  warn.mockRestore();
});
