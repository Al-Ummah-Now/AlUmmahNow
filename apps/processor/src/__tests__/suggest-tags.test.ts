/** `video.suggest`: the queued AI step of "From this video", against the real D1 schemas. The model is a mock. */
import { join } from 'path';
import { createLogger } from '@al-ummah/logger';
import {
  claimVideoSuggestJob, getVideoSuggestJob, INLINE_TRANSLATE_MODELS, MessageType, parseVideoTags, QURAN_CURRENT_KEY, QuranIndex, quranIndexKey,
  VIDEO_SUGGEST_KEEP_MS, videoSuggestHash, type SearchDb, type VideoSuggestPayload, type VideoSuggestSection,
} from '@al-ummah/shared-types';
import { CATEGORIZE_MAX_RETRIES } from '../categorize/queue';
import { clearQuranIndexCache } from '../quran/review-matcher';
import { isVideoSuggestMessage, processVideoSuggestMessages, purgeVideoSuggestJobs, type SuggestTagsEnv } from '../suggest-tags/job';
import { miniQuranRows } from './fixtures/quran-mini';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const SEARCH_MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'api-videos', 'migrations', 'search');
const logger = createLogger('processor-test', { logLevel: 'error' });
const SECTIONS: VideoSuggestSection[] = [{ source: 'title', text: 'The rulings of Zakat' }, { source: 'transcript', text: 'today we study trade goods' }];
const answer = (tags: unknown[]) => ({ response: JSON.stringify({ tags }), usage: { prompt_tokens: 500, completion_tokens: 60 } });

async function world(opts: { ai?: jest.Mock | null; config?: Record<string, unknown>; env?: Partial<SuggestTagsEnv>; sections?: VideoSuggestSection[]; quran?: boolean } = {}) {
  clearQuranIndexCache();
  const reports = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const search = createSqliteD1(SEARCH_MIGRATIONS_DIR);
  const db = search as unknown as SearchDb;
  if (opts.config) reports.raw.prepare('INSERT INTO moderation_config (key, value, updated_at) VALUES (?, ?, ?)').run('categorize', JSON.stringify(opts.config), 'now');
  const syncedAt = new Date().toISOString();
  const media: Record<string, string> = opts.quran === false ? {} : {
    [QURAN_CURRENT_KEY]: JSON.stringify({ version: 'v1', syncedAt }),
    [quranIndexKey('v1')]: JSON.stringify(QuranIndex.build(miniQuranRows(), 'v1', syncedAt)),
  };
  const run = opts.ai ?? jest.fn(async () => answer(['Zakat', 'trade goods', 'الزكاة']));
  const env = {
    REPORTS_DB: reports, SEARCH_DB: search, AI: opts.ai === null ? undefined : { run }, AI_CATEGORIZE_ENABLED: 'true',
    REVIEW_MEDIA: { get: async (key: string) => (media[key] ? { text: async () => media[key]! } : null) },
    ...opts.env,
  } as unknown as SuggestTagsEnv;
  const sections = opts.sections ?? SECTIONS;
  const payload: VideoSuggestPayload = { id: await videoSuggestHash('c1', sections), field: 'tags', channelId: 'c1', videoId: 'v1', sections };
  await claimVideoSuggestJob(db, { id: payload.id, channelId: 'c1', videoId: 'v1', userId: 'u1' });
  const send = async (attempts = 1, body: unknown = payload) => {
    const message = { id: 'm1', body: { type: MessageType.VideoSuggest, payload: body }, attempts, ack: jest.fn(), retry: jest.fn() };
    expect(isVideoSuggestMessage(message)).toBe(true);
    await processVideoSuggestMessages([message], env, logger);
    return message;
  };
  const spent = () => (reports.raw.prepare('SELECT reserved FROM ai_budget_daily').get() as { reserved: number } | undefined)?.reserved ?? 0;
  return { search, db, run, send, payload, spent, job: () => getVideoSuggestJob(db, payload.id) };
}

describe('video.suggest', () => {
  it('stores the model\'s tags for the form and, pending a person\'s choice, for the video', async () => {
    const w = await world();
    expect((await w.send()).ack).toHaveBeenCalled();
    expect(await w.job()).toMatchObject({ status: 'done', result: [
      { tag: 'Zakat', language: 'en', source: 'title' }, { tag: 'trade goods', language: 'en', source: 'transcript' }, { tag: 'الزكاة', language: 'ar', source: 'transcript' },
    ] });
    const row = w.search.raw.prepare('SELECT field, source, value, state FROM video_suggestions').get() as { value: string };
    expect(row).toMatchObject({ field: 'tags', source: 'ai', state: 'pending' });
    expect(parseVideoTags(row.value)).toHaveLength(3);
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][0]).toBe(INLINE_TRANSLATE_MODELS.primary);
    expect(w.spent()).toBeGreaterThan(0);
    // The same message again (a replay) costs nothing
    expect((await w.send()).ack).toHaveBeenCalled();
    expect(w.run).toHaveBeenCalledTimes(1);
  });

  it('never keeps a verse the model answers with', async () => {
    const w = await world({ ai: jest.fn(async () => answer(['قل هو الله أحد', 'لم يلد ولم يولد', 'الله الصمد', 'سورة الإخلاص'])) });
    await w.send();
    expect((await w.job())!.result.map((s) => s.tag)).toEqual(['سورة الإخلاص']);
    // No fresh copy to check against: only short Arabic names
    const unchecked = await world({ quran: false, ai: jest.fn(async () => answer(['لم يلد ولم يولد', 'الزكاة', 'Zakat'])) });
    await unchecked.send();
    expect((await unchecked.job())!.result.map((s) => s.tag)).toEqual(['الزكاة', 'Zakat']);
  });

  it('asks the second model when the first gives no usable answer', async () => {
    const ai = jest.fn(async (model: string) => (model === INLINE_TRANSLATE_MODELS.primary ? { response: 'Sorry' } : answer(['Zakat'])));
    const w = await world({ ai });
    await w.send();
    expect(ai.mock.calls.map(([model]) => model)).toEqual([INLINE_TRANSLATE_MODELS.primary, INLINE_TRANSLATE_MODELS.fallback]);
    expect((await w.job())!.result).toHaveLength(1);
  });

  it('retries with backoff, then marks the job failed and hands the message to the DLQ', async () => {
    const w = await world({ ai: jest.fn(async () => { throw new Error('model down'); }) });
    expect((await w.send(1)).retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect((await w.job())!.status).toBe('pending');
    const last = await w.send(CATEGORIZE_MAX_RETRIES + 1);
    expect(last.retry).toHaveBeenCalledWith(undefined);
    expect(last.ack).not.toHaveBeenCalled();
    expect((await w.job())!.status).toBe('failed');
    // Retry on the admin Errors page sends it again
    w.run.mockImplementation(async () => answer(['Zakat']));
    await w.send(1);
    expect((await w.job())!.status).toBe('done');
  });

  it('switched off or over the day\'s share: no model call, asked again later', async () => {
    const off = await world({ config: { enabled: false } });
    expect((await off.send()).ack).toHaveBeenCalled();
    expect((await off.job())!.status).toBe('off');
    expect(off.run).not.toHaveBeenCalled();
    const budget = await world({ config: { dailyNeuronCap: 1 } });
    await budget.send();
    expect((await budget.job())!.status).toBe('budget');
    expect(budget.run).not.toHaveBeenCalled();
    expect(await claimVideoSuggestJob(budget.db, { id: budget.payload.id, channelId: 'c1', userId: 'u1' })).toBe(false);
    expect(await claimVideoSuggestJob(budget.db, { id: budget.payload.id, channelId: 'c1', userId: 'u1' }, Date.now() + 61 * 60_000)).toBe(true);
  });

  it('a job deleted meanwhile (its account or video) and a broken message are dropped', async () => {
    const w = await world();
    w.search.raw.prepare('DELETE FROM video_suggestion_jobs').run();
    expect((await w.send()).ack).toHaveBeenCalled();
    expect((await w.send(1, { id: 'x' })).ack).toHaveBeenCalled();
    expect(w.run).not.toHaveBeenCalled();
    expect(w.search.raw.prepare('SELECT COUNT(*) AS n FROM video_suggestions').get()).toEqual({ n: 0 });
  });

  it('the test marker answers only where the hook is on', async () => {
    const sections: VideoSuggestSection[] = [{ source: 'title', text: 'A lesson [e2e-tags:Hajj|Umrah]' }];
    const on = await world({ sections, env: { CATEGORY_AI_TEST_HOOK: 'true' } });
    await on.send();
    expect((await on.job())!.result.map((s) => s.tag)).toEqual(['Hajj', 'Umrah']);
    expect(on.run).not.toHaveBeenCalled();
    const off = await world({ sections });
    await off.send();
    expect(off.run).toHaveBeenCalled();
  });

  it('answers past their time are purged', async () => {
    const w = await world();
    expect(await purgeVideoSuggestJobs(w.db)).toBe(0);
    expect(await purgeVideoSuggestJobs(w.db, Date.now() + VIDEO_SUGGEST_KEEP_MS + 1000)).toBe(1);
  });
});
