/**
 * The thumbnail of a checked video: fetched as api-videos signs it now, and waited for while it is not made yet
 * (production 2026-12-26: a check failed for good after its attempts, on a thumbnail that could not be read).
 */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, normaliseVideoReviewSettings, type ReviewThumbnail, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { handleVideoReviewScan, THUMBNAIL_WAITS, type ReviewConsumerEnv } from '../review/consumer';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'fatal' as never });
const STORED = 'https://vz-25839d05-80d.b-cdn.net/11111111-2222-4333-8444-555555555555/thumbnail.jpg';
const SIGNED = `${STORED}?token=abc&expires=1`;

function setup(answers: Array<ReviewThumbnail | number>, delivery: (url: string) => Response = (url) => (url === SIGNED ? picture() : new Response('', { status: 403 }))) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const queued: Array<{ payload: VideoReviewScanPayload; delaySeconds?: number | undefined }> = [];
  const fetched: string[] = [];
  const env: ReviewConsumerEnv = {
    REPORTS_DB: db,
    VIDEOS: {
      fetch: async (url: RequestInfo) => {
        expect(String(url)).toBe('https://videos.internal/internal/review/v1/thumbnail');
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        return typeof answer === 'number' ? new Response('{}', { status: answer }) : Response.json({ success: true, result: answer });
      },
    },
    INTERNAL_API_KEY: 'k',
    MODERATION_QUEUE: { send: async (m, options) => void queued.push({ payload: (m as { payload: VideoReviewScanPayload }).payload, delaySeconds: options?.delaySeconds }) },
    REVIEW_PROVIDER: 'fixture',
    VIDEO_REVIEW_ALLOWED: 'true',
  };
  const payload: VideoReviewScanPayload = {
    videoId: 'v1', reviewId: 'r1', timing: 'pre', mode: 'shadow', metadataText: 'A talk [review-fixture:clean]', thumbnail: { url: STORED }, trigger: 'metadata_edit',
    settings: normaliseVideoReviewSettings({ ...DEFAULT_VIDEO_REVIEW_SETTINGS, mode: 'shadow' }), queuedAt: '2026-12-26T00:00:00Z',
  };
  const fetchImpl = (async (url: RequestInfo | URL) => (fetched.push(String(url)), delivery(String(url)))) as typeof fetch;
  const scan = (p = payload, lastAttempt = false) => handleVideoReviewScan(p, env, logger, { lastAttempt, fetchImpl });
  const row = () => db.raw.prepare('SELECT * FROM content_reviews WHERE id = ?').get('r1') as Record<string, unknown>;
  return { queued, fetched, payload, scan, row, stored: () => JSON.stringify([row(), db.raw.prepare('SELECT * FROM content_review_findings').all()]) };
}
const picture = () => new Response('jpegbytes', { headers: { 'content-type': 'image/jpeg' } });
const ready: ReviewThumbnail = { url: SIGNED, stored: STORED, pending: false };
const pending: ReviewThumbnail = { url: null, stored: STORED, pending: true };

describe('the thumbnail of a checked video', () => {
  it('is fetched with the signature of now, which is kept nowhere', async () => {
    const t = setup([ready]);
    expect(await t.scan()).toEqual({ status: 'done', route: 'approve' });
    expect(t.fetched).toEqual([SIGNED]);
    expect(t.stored()).not.toContain('token=');
  });

  it('not made yet: the check waits without using an attempt, also on its last one, then goes on', async () => {
    const t = setup([pending, pending, ready]);
    expect(await t.scan()).toEqual({ status: 'continued' });
    expect(await t.scan(t.queued[0]!.payload, true)).toEqual({ status: 'continued' });
    expect(t.queued.map((q) => [q.payload.thumbnailWaits, q.payload.continuation, q.delaySeconds])).toEqual([[1, undefined, 300], [2, undefined, 300]]);
    expect(t.fetched).toEqual([]);
    expect(await t.scan(t.queued[1]!.payload)).toEqual({ status: 'done', route: 'approve' });
  });

  it('missing at the delivery host (404) is waited for too', async () => {
    const t = setup([ready], () => new Response('', { status: 404 }));
    expect(await t.scan()).toEqual({ status: 'continued' });
  });

  it('waits only so long: then a person decides', async () => {
    const t = setup([pending]);
    const last = { ...t.payload, thumbnailWaits: THUMBNAIL_WAITS };
    expect(await t.scan(last)).toEqual({ status: 'retry', error: 'thumbnail could not be read (not made yet)', delaySeconds: 60 });
    expect(await t.scan(last, true)).toEqual({ status: 'done', route: 'hold' });
    expect(t.queued).toEqual([]);
    expect(t.row().hold_cause).toBe('check_failed');
  });

  it('a refusal is a failed attempt that says what was answered', async () => {
    const t = setup([ready], () => new Response('', { status: 403 }));
    expect(await t.scan()).toEqual({ status: 'retry', error: 'thumbnail could not be read (HTTP 403)', delaySeconds: 60 });
  });

  it("an api-videos without the answer: the scan's own URL is used, as before", async () => {
    const t = setup([404], () => picture());
    expect(await t.scan()).toEqual({ status: 'done', route: 'approve' });
    expect(t.fetched).toEqual([STORED]);
  });
});
