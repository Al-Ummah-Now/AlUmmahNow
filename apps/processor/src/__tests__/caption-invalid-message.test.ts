/**
 * A caption message this processor cannot take is never dropped quietly: its version or job is failed
 * when the message says which it is, and an admin sees it.
 */
import { MessageType, captionClaimStateKey, captionVersionId } from '@al-ummah/shared-types';
import { CLAIM_LAST_ATTEMPT, processCaptionClaimMessages } from '../captions/claim';
import { CAPTION_JOB_LAST_ATTEMPT, processCaptionJobMessages } from '../captions/job';
import { processCaptionTranslateMessages } from '../captions/translate';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn() } as never;
const JOB = 'job-0000-1111';
const versionId = captionVersionId(1);
const realFetch = globalThis.fetch;
let items: Array<{ key: string; title: string; itemId?: string; retry?: { service: string; path: string; body: Record<string, unknown> } }> = [];

beforeEach(() => {
  items = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    for (const e of JSON.parse(String(init?.body)).events ?? []) items.push(e.action);
    return new Response('{}');
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const message = (payload: unknown, attempts = 1) => ({ body: { id: 'm1', type: MessageType.CaptionJob, payload }, attempts, ack: jest.fn(), retry: jest.fn() });

function setup(opts: { status?: number; body?: unknown; putFails?: boolean } = {}) {
  const store = new Map<string, string>();
  const calls: Array<{ path: string; body: unknown }> = [];
  const pending: Promise<unknown>[] = [];
  const env = {
    subtitles: {
      get: async () => null,
      delete: async () => undefined,
      put: async (key: string, value: string) => {
        if (opts.putFails) throw new Error('storage down');
        store.set(key, value);
        return { key };
      },
    },
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify(opts.body ?? {}), { status: opts.status ?? 200 });
      },
    },
    INTERNAL_API_KEY: 'internal',
    ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
  };
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  return { env: env as never, ctx, store, calls, settled: () => Promise.all(pending) };
}

describe('claims', () => {
  const invalid = (over: Record<string, unknown> = {}) => ({ videoId: 'v1', language: 'ar', versionId, transcriptKey: 'v1/on-device/elsewhere.json', source: 'on_device', requestedBy: 'owner', requestedAt: '2026-12-28T00:00:00.000Z', ...over });

  it('fails the version, flags it with its Retry and takes the message', async () => {
    const t = setup();
    const m = message(invalid());
    await processCaptionClaimMessages([m], t.env, t.ctx, logger);
    await t.settled();
    expect(JSON.parse(t.store.get(captionClaimStateKey({ videoId: 'v1', language: 'ar', versionId }))!)).toMatchObject({ status: 'failed', versionId, requestedBy: '' });
    expect(items).toEqual([expect.objectContaining({ key: `caption-claim:v1:${versionId}`, itemId: 'v1', retry: expect.objectContaining({ service: 'processor', path: '/internal/captions/claim' }) })]);
    expect([m.ack.mock.calls.length, m.retry.mock.calls.length]).toEqual([1, 0]);
  });

  it('flags one whose ids cannot be read, and touches nothing', async () => {
    for (const payload of [undefined, null, 'text', invalid({ videoId: '../x' }), invalid({ versionId: '../x' }), invalid({ language: 7 })]) {
      items = [];
      const t = setup();
      const m = message(payload);
      await processCaptionClaimMessages([m], t.env, t.ctx, logger);
      await t.settled();
      expect(t.store.size).toBe(0);
      expect(items).toEqual([expect.objectContaining({ key: 'caption-claim-invalid:m1' })]);
      expect(items[0]!.retry).toBeUndefined();
      expect(m.ack).toHaveBeenCalledTimes(1);
    }
  });

  it('comes again when the failure cannot be written, and is flagged on the last attempt', async () => {
    const t = setup({ putFails: true });
    const early = message(invalid());
    const late = message(invalid(), CLAIM_LAST_ATTEMPT);
    await processCaptionClaimMessages([early, late], t.env, t.ctx, logger);
    await t.settled();
    expect([early.ack.mock.calls.length, early.retry.mock.calls.length, late.ack.mock.calls.length]).toEqual([0, 1, 1]);
    expect(items).toHaveLength(1);
  });
});

describe.each([
  ['transcription', processCaptionJobMessages, 'transcription_failed'],
  ['translation', processCaptionTranslateMessages, 'translation_failed'],
] as const)('%s jobs', (_name, run, error) => {
  const invalid = { jobId: JOB, run: 2, videoId: 'v1', language: 'ar' };

  it('fails the job, flags it with its Retry and takes the message', async () => {
    const t = setup();
    const m = message(invalid);
    await run([m] as never, t.env, t.ctx, logger);
    await t.settled();
    expect(t.calls).toEqual([{ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error, run: 2 } }]);
    expect(items).toEqual([expect.objectContaining({ itemId: 'v1', retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: JOB } } })]);
    expect(m.ack).toHaveBeenCalledTimes(1);
  });

  it('says nothing about a job that is over, was sent again or is ready', async () => {
    for (const opts of [{ status: 404 }, { status: 409, body: { error: 'job_superseded' } }, { body: { result: { status: 'ready' } } }]) {
      const t = setup(opts);
      const m = message(invalid);
      await run([m] as never, t.env, t.ctx, logger);
      await t.settled();
      expect([items.length, m.ack.mock.calls.length]).toEqual([0, 1]);
    }
  });

  it('comes again when api-videos does not answer, and is flagged on the last attempt; without a job id it is only flagged', async () => {
    const t = setup({ status: 500 });
    const early = message(invalid);
    const late = message(invalid, CAPTION_JOB_LAST_ATTEMPT);
    await run([early, late] as never, t.env, t.ctx, logger);
    await t.settled();
    expect([early.ack.mock.calls.length, early.retry.mock.calls.length, late.ack.mock.calls.length, items.length]).toEqual([0, 1, 1, 1]);
    items = [];
    const unreadable = message({ jobId: '../x' });
    await run([unreadable] as never, t.env, t.ctx, logger);
    await t.settled();
    expect(items).toEqual([expect.objectContaining({ key: 'caption-job-invalid:m1' })]);
    expect(unreadable.ack).toHaveBeenCalledTimes(1);
  });
});
