/**
 * Producers drop the messages of LOG_ONLY_MESSAGE_TYPES (#864) because the processor only writes them
 * to its debug log. One that gets a real effect here must leave that list, or it would never arrive.
 */
import { LOG_ONLY_MESSAGE_TYPES, MessageType } from '@al-ummah/shared-types';
import { MessageProcessor } from '../messageProcessor';
import type { AlUmmahMessage, QueueEnvironment } from '../types';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

/** Every id a handler asks for, so none stops at a missing field before it does its work. */
const ids = ['userId', 'viewerId', 'channelId', 'videoId', 'commentId', 'playlistId', 'postId', 'tabId', 'profileId', 'id', 'historyId'];
const payload = {
  ...Object.fromEntries(ids.map((k) => [k, `${k}-1`])),
  type: 'watch_completed', progress: 90, duration: 100, watchPercentage: 90, title: 'Title', name: 'Name', text: 'Text', content: 'Text',
  timestamp: '2026-12-22T10:00:00.000Z',
};

/** An environment that writes down every binding a handler reaches for. */
function watchedEnv() {
  const used: string[] = [];
  const settings: Record<string, unknown> = { ENVIRONMENT: 'test', LOG_LEVEL: 'error', MESSAGE_ARCHIVE: 'off' };
  const env = new Proxy(settings, {
    get(target, key) {
      if (typeof key !== 'string' || key in target) return target[key as string];
      used.push(key);
      return undefined;
    },
  }) as unknown as QueueEnvironment;
  return { env, used };
}

async function process(type: MessageType) {
  const { env, used } = watchedEnv();
  const processor = new MessageProcessor(logger as never, undefined, { batchCounters: true });
  const result = await processor.processMessage({ id: `m-${type}`, type, payload, timestamp: Date.now() } as unknown as AlUmmahMessage, env);
  return { result, used, counters: (processor as unknown as { counters: { size: number } }).counters.size };
}

describe('messages that producers do not send', () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as never;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it.each([...LOG_ONLY_MESSAGE_TYPES].map((type) => [MessageType[type], type] as const))('%s is accepted and does nothing but log', async (_name, type) => {
    const { result, used, counters } = await process(type);
    expect(result).toMatchObject({ success: true });
    expect(used).toEqual([]);
    expect(counters).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([['ChannelUpdate', MessageType.ChannelUpdate], ['Subscribe', MessageType.Subscribe], ['CommunityPostCreated', MessageType.CommunityPostCreated]] as const)(
    'the check does see an effect: %s',
    async (_name, type) => {
      const { result, used } = await process(type);
      expect(used.length > 0 || !result.success).toBe(true);
      expect(LOG_ONLY_MESSAGE_TYPES.has(type)).toBe(false);
    }
  );
});
