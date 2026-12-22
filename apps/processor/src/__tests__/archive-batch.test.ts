/** #1922: the queue-message archive is one R2 object per batch, not one per message. */
import { ARCHIVE_PRIVACY_VERSION, ARCHIVE_TITLES_VERSION } from '@al-ummah/shared-types';
import worker from '../index';
import { MessageProcessor } from '../messageProcessor';
import { createLogger } from '@al-ummah/logger';
import { MessageType, type AlUmmahMessage, type QueueEnvironment } from '../types';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const VIEWER = 'usr_0123456789abcdef0123456789abcdef';
const CREATOR = 'usr_fedcba9876543210fedcba9876543210';
const AT = '2026-12-21T10:00:00.000Z';

const message = (id: string, type: MessageType, payload: Record<string, unknown>): AlUmmahMessage =>
  ({ id, type, timestamp: Date.parse(AT), payload }) as unknown as AlUmmahMessage;
const view = (id: string) =>
  message(id, MessageType.VideoView, { videoId: 'v1', videoTitle: 'A title', videoTitle_ar: 'عنوان', videoOwnerId: CREATOR, videoChannelId: 'c1', userId: VIEWER, trackedView: true, timestamp: AT });
const watch = (id: string) => message(id, MessageType.VideoWatchTime, { videoId: 'v1', videoChannelId: 'c1', seconds: 10, timestamp: AT });

function setup(put = jest.fn<Promise<unknown>, unknown[]>(async () => undefined)) {
  const notifications = createSqliteD1();
  const env = {
    MESSAGES_BUCKET: { put },
    NOTIFICATIONS_DB: notifications,
    REPORTS_DB: createSqliteD1(REPORTS_MIGRATIONS_DIR),
    MESSAGE_ARCHIVE: 'all',
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
  } as unknown as QueueEnvironment;
  const run = async (bodies: AlUmmahMessage[]) => {
    const messages = bodies.map((body) => ({ id: body.id, body, attempts: 1, ack: jest.fn(), retry: jest.fn() }));
    await worker.queue({ queue: 'al-ummah-now-videos', messages } as never, env);
    return messages;
  };
  const archived = () => put.mock.calls.filter(([key]) => /^\d{4}-\d{2}-\d{2}T/.test(String(key))) as unknown as [string, string, { customMetadata: Record<string, string> }][];
  return { env, notifications, put, run, archived };
}

describe('the archive of a queue batch', () => {
  it('writes one object for the whole batch, scrubbed and stamped', async () => {
    const { run, archived, notifications } = setup();
    const messages = await run([view('m1'), view('m2'), watch('m3'), watch('m4')]);
    expect(archived()).toHaveLength(1);
    const [key, body, options] = archived()[0];
    expect(key).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.batch-[0-9a-f-]{36}$/);
    expect(options.customMetadata).toEqual({ messageType: 'Batch', messages: '4', privacy: ARCHIVE_PRIVACY_VERSION, titles: ARCHIVE_TITLES_VERSION });
    const records = body.trim().split('\n').map((line) => JSON.parse(line));
    expect(records.map((r) => r.id).sort()).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(records.every((r) => r.privacy === ARCHIVE_PRIVACY_VERSION && r.timestampISO === AT)).toBe(true);
    for (const secret of [VIEWER, CREATOR, 'A title', 'عنوان']) expect(body).not.toContain(secret);
    expect(records.find((r) => r.id === 'm1').payload.userId).toMatch(/^ps_/);
    expect(notifications.raw.prepare('SELECT COUNT(*) AS n FROM archive_title_refs').get()).toEqual({ n: 0 });
    for (const m of messages) expect(m.ack).toHaveBeenCalledTimes(1);
  });

  it('keeps an own object for client analytics and for messages with a creator\'s title', async () => {
    const { run, archived, notifications } = setup();
    await run([
      watch('m1'),
      message('m2', MessageType.ClientAnalyticsEvent, { kind: 'performance', events: [], receivedAt: AT }),
      message('m3', MessageType.VideoLike, { videoId: 'v1', videoTitle: 'A title', videoOwnerId: CREATOR, userId: VIEWER, timestamp: AT }),
    ]);
    const types = archived().map(([, , options]) => options.customMetadata.messageType).sort();
    expect(types).toEqual(['Batch', 'ClientAnalyticsEvent', 'VideoLike']);
    // The video's owner and the person who liked it
    expect(notifications.raw.prepare('SELECT COUNT(*) AS n FROM archive_title_refs').get()).toEqual({ n: 2 });
  });

  it('a failed batch write is a warning: the messages are counted once and acknowledged', async () => {
    const { run, notifications } = setup(jest.fn(async () => { throw new Error('R2 down'); }));
    const messages = await run([view('m1'), watch('m2')]);
    for (const m of messages) {
      expect(m.ack).toHaveBeenCalledTimes(1);
      expect(m.retry).not.toHaveBeenCalled();
    }
    expect(notifications.raw.prepare("SELECT SUM(value) AS n FROM analytics_daily WHERE entity_type = 'video' AND metric = 'views'").get()).toEqual({ n: 1 });
  });

  it('writes nothing for an empty batch, and one object per message outside a batch', async () => {
    const { env, put, archived } = setup();
    const logger = createLogger({ service: 'test', level: 'error' } as never);
    await new MessageProcessor(logger, undefined, { batchCounters: true }).flushArchive(env);
    expect(put).not.toHaveBeenCalled();
    await new MessageProcessor(logger).processMessage(watch('m1'), env);
    expect(archived()).toHaveLength(1);
    expect(archived()[0][0]).toBe('2026-12-21T10-00-00.m1');
  });
});
