/**
 * Time limits of the model calls outside the video review: a call that never answers becomes an error
 * the job retries, and a queue run starts no message it has no time for. No model is called.
 */
import { createLogger } from '@al-ummah/logger';
import { WhisperCaptionAsr } from '../captions/job';
import { DeepLTranslator, WorkersAiTranslator } from '../captions/translator';
import { MODEL_MESSAGES_MS, whileInTime } from '../model-time';
import { MODEL_CALL_MS, runModel, type AiContext } from '../moderation/ai';
import * as reviewProvider from '../review/provider';

const logger = createLogger('processor-test', { logLevel: 'error' });
const never = () => new Promise<never>(() => undefined);
const batch = { items: [{ id: 'c1', text: 'مرحبا', quran: [] }], context: [] };

describe('a model call without an answer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(reviewProvider, 'assertRealAiAllowed').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** What the call ended with after `ms`; undefined: still going */
  async function after(ms: number, call: Promise<unknown>): Promise<unknown> {
    let ended: unknown;
    call.then((v) => (ended = v), (e: unknown) => (ended = e));
    await jest.advanceTimersByTimeAsync(ms);
    return ended;
  }

  it.each([
    ['text moderation, kids check, categories', MODEL_CALL_MS, () => runModel({ ai: { run: never }, db: {} as never, logger, spent: 0 } as AiContext, 'm', {}, 1, () => 1)],
    ['translation', MODEL_CALL_MS, () => new WorkersAiTranslator({ run: never }, {}).translate(batch, 'ar', 'en', {}, 'm', [])],
    ['transcription', 180_000, () => new WhisperCaptionAsr({ run: never }, 'm', {} as never).transcribe({ base64: '', startMs: 0, durationMs: 600_000 }, 'ar', undefined, [])],
  ])('%s: a retryable error at its limit, not before', async (_name, limit, call) => {
    const running = call();
    expect(await after(limit - 1_000, running)).toBeUndefined();
    expect(await after(1_000, running)).toMatchObject({ retryable: true, message: expect.stringContaining('no answer within') });
  });

  it('DeepL: an outage, so the caller goes on with Workers AI', async () => {
    const call = new DeepLTranslator('k:fx', {}, never as never).translate(batch, 'ar', 'en', {}, 'deepl-pro', []);
    expect(await after(30_000, call)).toMatchObject({ name: 'Error', code: 'unavailable', status: 504 });
  });
});

describe('messages of one queue run', () => {
  const message = (id: string) => ({ body: { id }, ack: jest.fn(), retry: jest.fn() });

  it('those without time left go back as new messages, at no retry', async () => {
    const messages = [message('a'), message('b'), message('c')];
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const queue = { send: jest.fn(async () => undefined) };
    const worked: string[] = [];
    await whileInTime(messages, 1_000, queue, logger, async (m) => {
      worked.push(m.body.id);
      if (m.body.id === 'b') now.mockReturnValue(1_000 + MODEL_MESSAGES_MS);
    });
    now.mockRestore();
    expect(worked).toEqual(['a', 'b']);
    expect(queue.send.mock.calls).toEqual([[{ id: 'c' }]]);
    expect(messages[2]!.ack).toHaveBeenCalledTimes(1);
    expect(messages[2]!.retry).not.toHaveBeenCalled();
  });

  it('a message that cannot be sent again is retried by the queue, never lost', async () => {
    const m = message('a');
    await whileInTime([m], Date.now() - MODEL_MESSAGES_MS, { send: async () => { throw new Error('queue down'); } }, logger, async () => undefined);
    expect(m.ack).not.toHaveBeenCalled();
    expect(m.retry).toHaveBeenCalledTimes(1);
  });
});
