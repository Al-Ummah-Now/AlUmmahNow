/**
 * Every place in the processor that writes a video record moves the video's version in the index (content_ownership), which
 * ends what the lists keep of it. Through the Worker's own queue handler, with the real D1 schemas.
 */
import { join } from 'path';
import { ownershipCompleteKey, syncOwnership } from '@al-ummah/shared-types';
import worker from '../index';
import { autoHideMessage } from '../moderation/auto-hide';
import { MessageType } from '../types';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const SEARCH_MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'api-videos', 'migrations', 'search');
const RECORD = { id: 'v1', title: 'lecture [e2e-category:fiqh]', userId: 'u1', channelId: 'c1', isPublic: true, uploadStatus: 'ready', dateCreated: '2026-12-01T00:00:00Z', comments: [{ id: 'k1', text: 'buy now' }] };

/** In-memory bucket whose writes get later times, as R2 gives them. */
function bucket(record: object) {
  let stored = { body: JSON.stringify(record), etag: 'e1', uploaded: new Date(1000) };
  return {
    read: () => JSON.parse(stored.body),
    time: () => stored.uploaded.getTime(),
    get: async () => ({ ...stored, text: async () => stored.body, json: async () => JSON.parse(stored.body) }),
    put: async (_key: string, body: string, options?: { onlyIf?: { etagMatches?: string } }) => {
      if (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== stored.etag) return null;
      stored = { body, etag: `${stored.etag}1`, uploaded: new Date(stored.uploaded.getTime() + 1000) };
      return { uploaded: stored.uploaded };
    },
  };
}

async function setup() {
  const reports = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const search = createSqliteD1(SEARCH_MIGRATIONS_DIR);
  const videos = bucket(RECORD);
  await syncOwnership(search as never, 'video', 'v1', RECORD, 1000, 1000);
  search.raw.prepare('INSERT OR REPLACE INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').run(ownershipCompleteKey('video'), '1', 1);
  reports.raw
    .prepare("INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, models, prompt_version, decision, priority, review_status, created_at) VALUES ('s1', 'comment', 'k1', 'v1', 'video_comment', 'm', 'p', 'hide', 1, 'pending', 'x')")
    .run();
  const env = { REPORTS_DB: reports, SEARCH_DB: search, NOTIFICATIONS_DB: createSqliteD1(), videos, AI_CATEGORIZE_ENABLED: 'true', CATEGORY_AI_TEST_HOOK: 'true', MESSAGE_QUEUE: { send: async () => undefined } };
  const row = () => ({ ...(search.raw.prepare("SELECT source_version AS version, category FROM content_ownership WHERE kind = 'video' AND id = 'v1'").get() as object) });
  const deliver = async (body: unknown) => {
    const message = { id: 'm', body, attempts: 1, ack: jest.fn(), retry: jest.fn() };
    await (worker.queue as unknown as (batch: unknown, env: unknown, ctx: unknown) => Promise<void>)({ queue: 'al-ummah-now-videos', messages: [message] }, env, { waitUntil: () => undefined });
    return message;
  };
  return { videos, row, deliver, search };
}

describe('a video written by the processor has its new version in the index', () => {
  it('a comment that the AI hides', async () => {
    const { videos, row, deliver } = await setup();
    await deliver(autoHideMessage({ signalId: 's1', surface: 'video_comment', subjectId: 'k1', parentId: 'v1' } as never));
    expect(videos.read().comments[0].status).toBe('held');
    expect(videos.time()).toBe(2000);
    expect(row()).toMatchObject({ version: 2000 });
  });

  it('a category that the AI gives', async () => {
    const { videos, row, deliver } = await setup();
    await deliver({ id: 'c', type: MessageType.CategorySuggest, payload: { subjectId: 'v1', subjectType: 'video', reason: 'upload' }, timestamp: 1 });
    expect(videos.read().category).toBe('fiqh');
    expect(videos.time()).toBe(2000);
    expect(row()).toEqual({ version: 2000, category: 'fiqh' });
  });
});

describe('an index write that another Worker could not do', () => {
  const told = (version: number) => ({ id: 'i', type: MessageType.SearchIndexSync, payload: { entity: 'video', readKey: 'v1', version }, timestamp: 1 });
  it('the record is read here, with the version it has by now', async () => {
    const { videos, row, deliver, search } = await setup();
    await videos.put('v1', JSON.stringify({ ...RECORD, category: 'seerah' }));
    await videos.put('v1', JSON.stringify({ ...RECORD, category: 'hadith' }));
    const message = await deliver(told(2000));
    expect(message.retry).not.toHaveBeenCalled();
    expect(row()).toEqual({ version: 3000, category: 'hadith' });
    expect({ ...(search.raw.prepare("SELECT source_version AS version, category FROM search_videos WHERE id = 'v1'").get() as object) }).toEqual({ version: 3000, category: 'hadith' });
  });

  it('a video that is gone by then loses its row, one that cannot be read is tried again', async () => {
    const { videos, row, deliver } = await setup();
    const { get } = videos;
    videos.get = async () => { throw new Error('10001'); };
    expect((await deliver(told(2000))).retry).toHaveBeenCalled();
    expect(row()).toMatchObject({ version: 1000 });
    videos.get = (async () => null) as never;
    await deliver(told(2000));
    expect(row()).toEqual({});
    videos.get = get;
  });
});
