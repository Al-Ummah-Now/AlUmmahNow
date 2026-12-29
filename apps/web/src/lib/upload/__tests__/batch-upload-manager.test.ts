/**
 * BatchUploadManager across batches: after a batch finishes the same manager
 * takes more files and uploads only those, an empty add is a no-op, files
 * picked again are shown as already uploaded, and "Clear finished" removes
 * only finished rows.
 */
import type { TusCallbacks } from '@al-ummah/shared-types';

const tus = {
  created: new Map<string, TusCallbacks>(),
  started: [] as string[],
  cancelled: [] as string[],
};

jest.mock('../TusParallelManager', () => ({
  TusParallelManager: jest.fn().mockImplementation(() => ({
    setConcurrencyLimit: jest.fn(),
    createUpload: jest.fn((id: string, _file: File, _config: unknown, callbacks: TusCallbacks) => {
      tus.created.set(id, callbacks);
    }),
    start: jest.fn(async (id: string) => {
      tus.started.push(id);
    }),
    pause: jest.fn(),
    resume: jest.fn(),
    hasUpload: jest.fn((id: string) => tus.created.has(id)),
    cancel: jest.fn((id: string) => tus.cancelled.push(id)),
    clearAll: jest.fn(),
  })),
}));
jest.mock('../UploadOptimizer', () => ({
  UploadOptimizer: jest.fn().mockImplementation(() => ({ getOptimalConcurrency: () => 3, updateBandwidth: jest.fn() })),
}));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { BatchUploadManager, type BatchUploadEntry } from '../BatchUploadManager';
import { logger } from '@/lib/logger-client';

const entry = (n: number): BatchUploadEntry => ({
  file: new File(['x'], `${n}.mp4`, { type: 'video/mp4' }),
  videoId: `v${n}`,
  tusConfig: { tusEndpoint: 'https://api.test/api/videos/tus', tusHeaders: {}, metadata: { videoId: `v${n}`, tusSessionId: `s${n}` }, chunkSize: 1, expiresAt: '' },
});

const rows = (m: BatchUploadManager) => Array.from(m.getQueueState().values());
const finishAll = (m: BatchUploadManager) => {
  for (const item of rows(m)) if (item.status === 'uploading') tus.created.get(item.id)!.onSuccess?.(item.id);
};

describe('BatchUploadManager', () => {
  beforeEach(() => {
    tus.created.clear();
    tus.started.length = 0;
    tus.cancelled.length = 0;
    jest.clearAllMocks();
  });

  it('uploads in the order the queue was put in (rename order)', async () => {
    const m = new BatchUploadManager();
    await m.addVideos([entry(1), entry(2), entry(3)], {});
    const ids = rows(m).map((r) => r.id);
    m.reorder([ids[2], ids[0]]);
    expect(rows(m).map((r) => r.videoId)).toEqual(['v3', 'v1', 'v2']);
    await m.startUploads();
    expect(tus.started.map((id) => m.getQueueState().get(id)!.videoId)).toEqual(['v3', 'v1', 'v2']);
  });

  it('takes more files after a batch finished and uploads only the new ones', async () => {
    const m = new BatchUploadManager();
    const succeeded: string[] = [];
    m.onUploadSuccess((item) => succeeded.push(item.videoId!));

    await m.addVideos([entry(1), entry(2)], {});
    await m.startUploads();
    finishAll(m);
    expect(rows(m).map((r) => r.status)).toEqual(['completed', 'completed']);

    await m.addVideos([entry(3), entry(4)], {});
    expect(rows(m).map((r) => r.status)).toEqual(['completed', 'completed', 'pending', 'pending']);

    tus.started.length = 0;
    await m.startUploads();
    expect(tus.started).toHaveLength(2);
    expect(tus.started.every((id) => ['v3', 'v4'].includes(m.getQueueState().get(id)!.videoId!))).toBe(true);
    finishAll(m);
    expect(rows(m).every((r) => r.status === 'completed')).toBe(true);
    expect(succeeded).toEqual(['v1', 'v2', 'v3', 'v4']);
    expect(m.getProgress()).toMatchObject({ total: 4, completed: 4, pending: 0, uploading: 0 });
  });

  it('an empty add does nothing and does not throw', async () => {
    const m = new BatchUploadManager();
    const progress = jest.fn();
    m.onProgressUpdate(progress);
    await expect(m.addVideos([], {})).resolves.toEqual([]);
    expect(rows(m)).toEqual([]);
    expect(progress).not.toHaveBeenCalled();
  });

  it('shows a re-picked file as already uploaded, on its row or as a new finished row', async () => {
    const m = new BatchUploadManager();
    await m.addVideos([entry(1)], {});
    await m.startUploads();
    finishAll(m);
    const [first] = rows(m);
    m.markAlreadyUploaded(first.id);
    expect(m.getQueueState().get(first.id)).toMatchObject({ status: 'completed', alreadyUploaded: true, videoId: 'v1' });

    const file = new File(['y'], 'old.mp4');
    const id = m.addAlreadyUploaded(file, 'v-old', {});
    expect(m.getQueueState().get(id)).toMatchObject({ status: 'completed', alreadyUploaded: true, videoId: 'v-old', progress: 100 });
    // Nothing is uploaded for it
    expect(tus.created.has(id)).toBe(false);
    tus.started.length = 0;
    await m.startUploads();
    expect(tus.started).toEqual([]);
  });

  it('a file held without a video waits, starts by itself once it has one, and can be refused', async () => {
    const m = new BatchUploadManager();
    const { file, videoId, tusConfig } = entry(1);
    const id = m.addHeld(file, {}, { phase: 'waiting' });
    expect(m.getQueueState().get(id)).toMatchObject({ status: 'pending', phase: 'waiting' });
    await m.startUploads();
    expect(tus.started).toEqual([]);
    expect(m.getQueueState().get(id)).toMatchObject({ status: 'uploading', phase: 'waiting' });

    m.setHold(id, { stop: { reason: 'plan', retryAt: 5 } });
    expect(m.getQueueState().get(id)).toMatchObject({ status: 'failed', stop: { reason: 'plan', retryAt: 5 } });
    m.setHold(id, { phase: 'waiting' });
    await m.attachVideo(id, videoId, { ...tusConfig, finishBy: '2027-01-11' });
    expect(tus.started).toEqual([id]);
    expect(m.getQueueState().get(id)).toMatchObject({ status: 'uploading', videoId: 'v1', finishBy: '2027-01-11' });
    expect(m.getQueueState().get(id)!.stop).toBeUndefined();
  });

  it('keeps what an upload tells: saved bytes, its address, going on, the last day', async () => {
    const onSaved = jest.fn();
    const onUploadUrl = jest.fn();
    const m = new BatchUploadManager(3, { onSaved, onUploadUrl });
    const { file, videoId, tusConfig } = entry(1);
    const [id] = await m.addVideos([{ file, videoId, tusConfig }], {});
    await m.startUploads();
    const tell = tus.created.get(id)!;
    tell.onUploadUrl!(id, 'https://api.test/k.v1');
    tell.onSaved!(id, 1);
    expect(onUploadUrl).toHaveBeenCalledWith(expect.objectContaining({ id }), 'https://api.test/k.v1');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id, bytesSaved: 1 }), 1);
    tell.onProgress!(id, 42, 100);
    m.getQueueState().get(id)!.bytesTotal = 100;
    tell.onGoingOn!(id, 42);
    expect(m.getQueueState().get(id)!.goingOnFrom).toBe(42);
    tell.onProgress!(id, 43, 100);
    expect(m.getQueueState().get(id)!.goingOnFrom).toBeUndefined();
    m.setFinishBy(id, '2027-01-11');
    expect(m.getQueueState().get(id)!.finishBy).toBe('2027-01-11');
    m.setFinishBy(id, undefined);
    expect(m.getQueueState().get(id)!.finishBy).toBeUndefined();
  });

  it('"Clear finished" removes completed and cancelled rows only', async () => {
    const m = new BatchUploadManager();
    await m.addVideos([entry(1), entry(2), entry(3), entry(4)], {});
    const [a, b, c] = rows(m);
    await m.startUploads();
    tus.created.get(a.id)!.onSuccess?.(a.id);
    await m.cancelUpload(b.id);
    tus.created.get(c.id)!.onError?.(c.id, new Error('tus: response code: 500, response text: {"error":"raw"}'));

    m.clearFinished();
    expect(rows(m).map((r) => r.status)).toEqual(['failed', 'uploading']);
    // The raw tus text is reported for the logs
    expect(logger.error).toHaveBeenCalledWith('[BatchUploadManager] Upload tus failed', expect.objectContaining({ error: expect.any(Error) }));
  });
});
