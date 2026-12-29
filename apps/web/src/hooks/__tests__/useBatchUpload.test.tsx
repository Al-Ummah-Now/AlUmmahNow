/**
 * useBatchUpload across batches (production 2026-11-10: "added videos,
 * uploaded, tried to add again, error"):
 * - after a batch finishes, more files can be added and uploaded, any number of times;
 * - re-picking uploaded files shows "already uploaded" (no new video, no error),
 *   in the same page and after a reload;
 * - finished rows never count towards the files of one batch;
 * - the user never sees a raw error; a version-skew error goes to the
 *   version-skew recovery instead of the banner.
 */
import { renderHook, act } from '@testing-library/react';
import type { TusCallbacks } from '@al-ummah/shared-types';
import { AR_TRANSLATIONS, EN_TRANSLATIONS, isolateText } from '@al-ummah/shared-types';

const tus = { created: new Map<string, TusCallbacks>() };

jest.mock('@/lib/upload/TusParallelManager', () => ({
  TusParallelManager: jest.fn().mockImplementation(() => ({
    setConcurrencyLimit: jest.fn(),
    createUpload: jest.fn((id: string, _f: File, _c: unknown, callbacks: TusCallbacks) => tus.created.set(id, callbacks)),
    start: jest.fn(async () => undefined),
    pause: jest.fn(),
    resume: jest.fn(),
    hasUpload: jest.fn((id: string) => tus.created.has(id)),
    cancel: jest.fn(),
    clearAll: jest.fn(),
  })),
}));
jest.mock('@/lib/upload/UploadOptimizer', () => ({
  UploadOptimizer: jest.fn().mockImplementation(() => ({
    getOptimalConcurrency: () => 3,
    getOptimalChunkSize: () => 1024,
    canHandleBatchUpload: () => true,
    getRecommendedBatchSize: () => 15,
    updateBandwidth: jest.fn(),
  })),
}));
jest.mock('@/lib/api/upload-client', () => ({ SIGNED_OUT_CODE: 'signed_out', initiateBatchUpload: jest.fn(), completeVideoUpload: jest.fn(), getVideoUploadStatus: jest.fn(async () => ({ success: false })) }));
jest.mock('@/lib/upload/resilient-tus', () => ({
  requestUploadResume: jest.fn(),
  grantedUploadUrl: (endpoint: string, grant: { tusUploadId?: string }) => (grant.tusUploadId ? `${endpoint}/${grant.tusUploadId}` : undefined),
  UploadStopped: class UploadStopped extends Error {},
}));
jest.mock('@/lib/auth/client-token', () => ({ fetchUploadAuthorization: jest.fn(async () => 'Bearer t') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/version-skew/VersionSkewProvider', () => ({ useHoldReloadWhile: jest.fn() }));
jest.mock('@/lib/version-skew/recovery', () => ({
  holdReload: () => () => undefined,
  recoverFromVersionSkew: jest.fn((error: unknown) => /Server Action .* was not found/.test(String((error as Error)?.message))),
}));
let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang: mockLang }),
}));
const mockMarkTerms = jest.fn();
jest.mock('@/hooks/useCreatorAccess', () => ({ refreshCreatorAccess: jest.fn(async () => undefined), markCreatorTermsRequired: () => mockMarkTerms() }));

import { useBatchUpload } from '../useBatchUpload';
import { initiateBatchUpload, completeVideoUpload, getVideoUploadStatus } from '@/lib/api/upload-client';
import { fetchUploadAuthorization } from '@/lib/auth/client-token';
import { findRememberedUpload, rememberUpload, unfinishedUploads, type UnfinishedUpload } from '@/lib/upload/resume-store';
import { requestUploadResume } from '@/lib/upload/resilient-tus';
import { recoverFromVersionSkew } from '@/lib/version-skew/recovery';
import { logger } from '@/lib/logger-client';

const initiate = initiateBatchUpload as jest.Mock;
const complete = completeVideoUpload as jest.Mock;
const resume = requestUploadResume as jest.Mock;
const authorization = fetchUploadAuthorization as jest.Mock;
const uploadStatus = getVideoUploadStatus as jest.Mock;
const stops = (hook: ReturnType<typeof setup>['hook']) => hook.result.current.files.map((f) => f.stop?.reason);
/** The internet comes back: every wait of the page ends */
const online = async () => {
  for (let i = 0; i < 3; i++) await act(async () => {
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

let videoN = 0;
initiate.mockImplementation(async (videos: unknown[]) => ({
  success: true,
  result: videos.map(() => {
    videoN++;
    return { videoId: `v${videoN}`, tusSessionId: `s${videoN}`, expiresAt: '', chunkSize: 1024, resumable: true };
  }),
}));

const mp4 = (name: string) => new File(['x'], name, { type: 'video/mp4', lastModified: 1 });

function setup() {
  const onError = jest.fn();
  const hook = renderHook(() => useBatchUpload({ channelId: 'ch1', onError }));
  return { onError, hook };
}

async function uploadAll(hook: ReturnType<typeof setup>['hook']) {
  await act(async () => {
    await hook.result.current.startUpload();
  });
  await act(async () => {
    for (const item of hook.result.current.files) {
      if (item.status === 'uploading') tus.created.get(item.id)!.onSuccess?.(item.id);
    }
  });
}

const statuses = (hook: ReturnType<typeof setup>['hook']) => hook.result.current.files.map((f) => f.status);

describe('empty batch video', () => {
  it.each([
    ['en', `“${isolateText('empty.mp4')}” is empty.`],
    ['ar', `الملف «${isolateText('empty.mp4')}» فارغ.`],
  ] as const)('rejects the selection before initiating and names the empty file (%s)', async (lang, message) => {
    mockLang = lang;
    initiate.mockClear();
    const { hook, onError } = setup();
    const empty = new File([], 'empty.mp4', { type: 'video/mp4' });
    await act(async () => { await hook.result.current.addFiles([mp4('valid.mp4'), empty]); });
    expect(onError).toHaveBeenCalledWith(message);
    expect(hook.result.current.files).toEqual([]);
    expect(initiate).not.toHaveBeenCalled();
    mockLang = 'en';
  });
});

describe('useBatchUpload', () => {
  beforeEach(() => {
    mockLang = 'en';
    window.localStorage.clear();
    tus.created.clear();
    initiate.mockClear();
    complete.mockReset().mockResolvedValue({ success: true });
    resume.mockReset();
    (logger.error as jest.Mock).mockClear();
  });

  it('queues picked files in natural file name order, not the order the OS handed them over in', async () => {
    const { hook } = setup();
    await act(async () => {
      await hook.result.current.addFiles([mp4('Lesson 10.mp4'), mp4('Lesson 2.mp4'), mp4('Lesson 1.mp4')]);
    });
    expect(initiate.mock.calls[0][0].map((v: { title: string }) => v.title)).toEqual(['Lesson 1', 'Lesson 2', 'Lesson 10']);
    expect(hook.result.current.files.map((f) => f.file.name)).toEqual(['Lesson 1.mp4', 'Lesson 2.mp4', 'Lesson 10.mp4']);
  });

  it('sends the real video type of an iPhone MOV and of files the browser gave no type (#1938)', async () => {
    const { hook } = setup();
    const picked = [
      new File(['x'], 'IMG_0001.MOV', { type: 'video/quicktime', lastModified: 1 }),
      new File(['x'], 'lesson.mkv', { type: '', lastModified: 2 }),
      new File(['x'], 'old.avi', { type: 'video/avi', lastModified: 3 }),
    ];
    await act(async () => {
      await hook.result.current.addFiles(picked);
    });
    const sent = Object.fromEntries(initiate.mock.calls[0][0].map((v: { title: string; mimeType: string }) => [v.title, v.mimeType]));
    expect(sent).toEqual({ IMG_0001: 'video/quicktime', lesson: 'video/x-matroska', old: 'video/x-msvideo' });
  });

  it('adds and uploads more files after a batch finished, again and again', async () => {
    const { hook, onError } = setup();
    for (let round = 0; round < 3; round++) {
      await act(async () => {
        await hook.result.current.addFiles([mp4(`r${round}-a.mp4`), mp4(`r${round}-b.mp4`)]);
      });
      expect(statuses(hook).filter((s) => s === 'pending')).toHaveLength(2);
      await uploadAll(hook);
      expect(hook.result.current.isUploading).toBe(false);
      expect(statuses(hook).every((s) => s === 'completed')).toBe(true);
    }
    expect(hook.result.current.files).toHaveLength(6);
    expect(initiate).toHaveBeenCalledTimes(3);
    expect(complete).toHaveBeenCalledTimes(6);
    expect(onError).not.toHaveBeenCalled();
  });

  it('re-picking the uploaded files marks them already uploaded: no new video, no error', async () => {
    const { hook, onError } = setup();
    const files = [mp4('a.mp4'), mp4('b.mp4')];
    await act(async () => {
      await hook.result.current.addFiles(files);
    });
    await uploadAll(hook);
    initiate.mockClear();

    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4'), mp4('b.mp4')]);
    });
    expect(initiate).not.toHaveBeenCalled();
    expect(hook.result.current.files).toHaveLength(2);
    expect(hook.result.current.files.every((f) => f.status === 'completed' && f.alreadyUploaded)).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('after a reload, a file uploaded before gets an "already uploaded" row with its video', async () => {
    const first = setup();
    await act(async () => {
      await first.hook.result.current.addFiles([mp4('a.mp4')]);
    });
    await uploadAll(first.hook);
    const videoId = first.hook.result.current.files[0].videoId;
    first.hook.unmount();

    // A new page: the queue is empty, the remembered upload says the video is finished
    resume.mockResolvedValue({ kind: 'completed' });
    initiate.mockClear();
    const { hook, onError } = setup();
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4'), mp4('new.mp4')]);
    });
    expect(resume).toHaveBeenCalledWith('https://api.test', videoId, expect.anything());
    expect(initiate).toHaveBeenCalledTimes(1);
    expect(initiate.mock.calls[0][0]).toHaveLength(1);
    const rows = hook.result.current.files;
    expect(rows.find((r) => r.file.name === 'a.mp4')).toMatchObject({ status: 'completed', alreadyUploaded: true, videoId });
    expect(rows.find((r) => r.file.name === 'new.mp4')).toMatchObject({ status: 'pending' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('a pick with nothing new (all queued already) adds nothing and shows no error', async () => {
    const { hook, onError } = setup();
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    initiate.mockClear();
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    expect(initiate).not.toHaveBeenCalled();
    expect(hook.result.current.files).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('finished rows do not count towards the files of one batch; of more files the first go in, and no number of ours is said', async () => {
    const { hook, onError } = setup();
    const batch = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => mp4(`${prefix}${i}.mp4`));
    await act(async () => {
      await hook.result.current.addFiles(batch('a', 15));
    });
    await uploadAll(hook);
    await act(async () => {
      await hook.result.current.addFiles(batch('b', 15));
    });
    expect(onError).not.toHaveBeenCalled();
    expect(statuses(hook).filter((s) => s === 'pending')).toHaveLength(15);

    // 15 waiting: one more does not fit
    await act(async () => {
      await hook.result.current.addFiles(batch('c', 1));
    });
    expect(onError).toHaveBeenCalledWith(EN_TRANSLATIONS.uploadStatus.line.restLater);
    expect(onError.mock.calls.flat().join(' ')).not.toMatch(/\d/);
    expect(hook.result.current.files).toHaveLength(30);

    // "Clear finished" keeps the waiting files
    act(() => hook.result.current.clearFinished());
    expect(statuses(hook)).toEqual(Array(15).fill('pending'));
  });

  it('a failed add shows a friendly message, never the raw API error', async () => {
    const { hook, onError } = setup();
    initiate.mockResolvedValueOnce({ success: false, error: 'TypeError: Cannot read properties of undefined (reading guid)' });
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/^Failed to initialize batch upload\. Please try again\. \(Reference: ERR-[A-Z0-9]{4}-[A-Z0-9]{4}\)$/));
    expect(logger.error).toHaveBeenCalledWith('[useBatchUpload] initiate failed', expect.objectContaining({ ref: expect.stringMatching(/^ERR-/) }));
    expect(hook.result.current.isInitiating).toBe(false);
  });

  it('a version-skew error goes to the skew recovery, not the error banner', async () => {
    const { hook, onError } = setup();
    initiate.mockRejectedValueOnce(new Error('Server Action "7f00" was not found on the server.'));
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    expect(recoverFromVersionSkew).toHaveBeenCalledWith(expect.any(Error), 'batch-add');
    expect(onError).not.toHaveBeenCalled();
  });

  it('a start that throws shows a friendly message and brings the actions back', async () => {
    const { hook, onError } = setup();
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    const { BatchUploadManager } = jest.requireActual('@/lib/upload/BatchUploadManager');
    const spy = jest.spyOn(BatchUploadManager.prototype, 'startUploads').mockRejectedValueOnce(new Error('raw boom'));
    // The row is still pending, so isUploading stays true only while something is active
    jest.spyOn(BatchUploadManager.prototype, 'getQueueState').mockReturnValueOnce(new Map());
    await act(async () => {
      await hook.result.current.startUpload();
    });
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/^Upload failed \(Reference: ERR-[A-Z0-9]{4}-[A-Z0-9]{4}\)$/));
    expect(onError).not.toHaveBeenCalledWith('raw boom');
    expect(hook.result.current.isUploading).toBe(false);
    spy.mockRestore();
  });

  it('a failed complete call is reported, not shown (processing is tracked server-side)', async () => {
    const { hook, onError } = setup();
    complete.mockResolvedValue({ success: false, error: 'raw 500' });
    await act(async () => {
      await hook.result.current.addFiles([mp4('a.mp4')]);
    });
    await uploadAll(hook);
    expect(onError).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('[useBatchUpload] complete failed', expect.objectContaining({ error: 'raw 500', videoId: expect.stringMatching(/^v\d+$/) }));
  });

  it('a batch the plan takes in part: the first files start, the rows of the rest say when, and they start by themselves', async () => {
    jest.useFakeTimers({ advanceTimers: true });
    try {
      initiate.mockImplementationOnce(async (videos: unknown[]) => ({
        success: true,
        result: videos.slice(0, 4).map((_, i) => ({ videoId: `p${i}`, tusSessionId: `ps${i}`, expiresAt: '', chunkSize: 1024, resumable: true })),
        deferred: { count: videos.length - 4, indexes: [], retryAfter: 23 * 60, retryAt: '' },
      }));
      const { hook, onError } = setup();
      const files = Array.from({ length: 11 }, (_, i) => mp4(`f${i}.mp4`));
      await act(async () => {
        await hook.result.current.addFiles(files);
      });
      expect(hook.result.current.files).toHaveLength(11);
      expect(stops(hook)).toEqual([...Array(4).fill(undefined), ...Array(7).fill('plan')]);
      expect(hook.result.current.files[5].stop!.retryAt! - Date.now()).toBeGreaterThan(22 * 60_000);
      expect(onError).not.toHaveBeenCalled();
      await act(async () => {
        jest.advanceTimersByTime((23 * 60 + 2) * 1000);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(initiate).toHaveBeenCalledTimes(2);
      expect((initiate.mock.calls[1][0] as unknown[]).length).toBe(7);
      expect(hook.result.current.files).toHaveLength(11);
      expect(stops(hook).every((s) => s === undefined)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('files refused for the creator Terms stay in the list and are asked for again after accepting, once', async () => {
    const { hook, onError } = setup();
    initiate.mockResolvedValueOnce({ success: false, status: 403, code: 'terms_required', error: 'x' });
    const names = () => initiate.mock.calls.map((c) => c[0].map((v: { title: string }) => v.title).join());
    await act(async () => { await hook.result.current.addFiles([mp4('a.mp4'), mp4('b.mp4')]); });
    expect(onError).toHaveBeenLastCalledWith(EN_TRANSLATIONS.creator.termsRequired);
    expect(mockMarkTerms).toHaveBeenCalledTimes(1);
    expect(stops(hook)).toEqual(['terms', 'terms']);
    await act(async () => { await hook.result.current.addRefusedFiles(); });
    await act(async () => { await hook.result.current.addRefusedFiles(); });
    expect(names()).toEqual(['a,b', 'a,b']);
    expect(hook.result.current.files.map((f) => [f.file.name, f.status, f.stop])).toEqual([['a.mp4', 'uploading', undefined], ['b.mp4', 'uploading', undefined]]);
  });

  it('a refused batch says why in its rows, never the server text', async () => {
    initiate.mockResolvedValueOnce({ success: false, code: 'upload_limit', retryAfter: 1380, error: 'Rate limit exceeded: hour' });
    const { hook, onError } = setup();
    await act(async () => { await hook.result.current.addFiles([mp4('x.mp4')]); });
    initiate.mockResolvedValueOnce({ success: false, code: 'uploads_by_invitation', error: 'Uploads are off for this account' });
    await act(async () => { await hook.result.current.addFiles([mp4('y.mp4')]); });
    expect(stops(hook)).toEqual(['plan', 'account']);
    expect(onError).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('one video that is too long says so, and the others still go in', async () => {
    const refused = { success: false, status: 413, code: 'upload_too_large', problem: 'video_too_long', error: 'x' };
    initiate.mockResolvedValueOnce(refused).mockResolvedValueOnce(refused);
    const { hook } = setup();
    await act(async () => { await hook.result.current.addFiles([mp4('a.mp4'), mp4('b.mp4')]); });
    expect(hook.result.current.files.map((f) => f.stop?.reason)).toEqual(expect.arrayContaining(['long', undefined]));
    await act(async () => { hook.result.current.addOverLimits([{ file: mp4('c.mp4'), reason: 'long' }, { file: mp4('d.mp4'), reason: 'large' }]); });
    expect(stops(hook).slice(-2)).toEqual(['long', 'large']);
  });

  it('without internet the files wait in the list, and go in by themselves when it is back', async () => {
    authorization.mockRejectedValueOnce(new Error('offline'));
    const { hook, onError } = setup();
    let adding!: Promise<void>;
    await act(async () => {
      adding = hook.result.current.addFiles([mp4('a.mp4')]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(hook.result.current.files[0]).toMatchObject({ status: 'pending', phase: 'waiting' });
    expect(hook.result.current.isInitiating).toBe(false);
    // Started while it waits: it begins once it has its video
    await act(async () => { await hook.result.current.startUpload(); });
    await online();
    await act(async () => { await adding; });
    expect(initiate).toHaveBeenCalledTimes(1);
    expect(hook.result.current.files).toHaveLength(1);
    expect(hook.result.current.files[0]).toMatchObject({ status: 'uploading', videoId: expect.any(String) });
    expect(onError).not.toHaveBeenCalled();
  });

  it('signed out: the row asks to sign in, and goes on afterwards', async () => {
    authorization.mockResolvedValueOnce(null);
    const { hook } = setup();
    let adding!: Promise<void>;
    await act(async () => {
      adding = hook.result.current.addFiles([mp4('a.mp4')]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(hook.result.current.files[0].phase).toBe('signin');
    await online();
    await act(async () => { await adding; });
    expect(hook.result.current.files[0].videoId).toBeTruthy();
  });

  it('never makes a second video because the first one could not be asked for', async () => {
    const file = mp4('a.mp4');
    rememberUpload(file, 'ch1', 'v-old');
    resume.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue({ kind: 'grant', tusSessionId: 's', tusUploadId: 'k.v-old', finishBy: '2027-01-11' });
    const { hook } = setup();
    let adding!: Promise<void>;
    await act(async () => {
      adding = hook.result.current.addFiles([file]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await online();
    await act(async () => { await adding; });
    expect(initiate).not.toHaveBeenCalled();
    expect(hook.result.current.files[0]).toMatchObject({ videoId: 'v-old', finishBy: '2027-01-11' });
  });

  const left: UnfinishedUpload = { videoId: 'v-left', channelId: 'ch1', savedAt: Date.now(), name: 'a.mp4', size: 1, lastModified: 1, hash: 'h', title: 'A talk', savedBytes: 1 };

  it('an upload a closed page left goes on at once in its own video', async () => {
    resume.mockResolvedValue({ kind: 'grant', tusSessionId: 's', tusUploadId: 'k.v-left' });
    const { hook } = setup();
    await act(async () => { await hook.result.current.continueUpload(left, mp4('renamed.mp4')); });
    expect(initiate).not.toHaveBeenCalled();
    expect(hook.result.current.files[0]).toMatchObject({ status: 'uploading', videoId: 'v-left', metadata: { title: 'A talk' } });
    expect(findRememberedUpload(mp4('renamed.mp4'), 'ch1')).toMatchObject({ videoId: 'v-left', hash: 'h' });
    expect(findRememberedUpload(mp4('a.mp4'), 'ch1')).toBeNull();
  });

  it('when its video was deleted it says so and makes no new one', async () => {
    resume.mockResolvedValue({ kind: 'gone', message: 'x' });
    const { hook } = setup();
    await act(async () => { await hook.result.current.continueUpload(left, mp4('a.mp4')); });
    expect(initiate).not.toHaveBeenCalled();
    expect(stops(hook)).toEqual(['deleted']);
    expect(hook.result.current.isUploading).toBe(false);
  });

  it('a paused upload takes the newest last day, and none when nothing is removed', async () => {
    const { hook } = setup();
    await act(async () => { await hook.result.current.addFiles([mp4('a.mp4')]); });
    await act(async () => { await hook.result.current.startUpload(); });
    const { id } = hook.result.current.files[0];
    uploadStatus.mockResolvedValueOnce({ success: true, result: { finishBy: '2027-01-12' } });
    await act(async () => { await hook.result.current.pauseUpload(id); });
    expect(hook.result.current.files[0].finishBy).toBe('2027-01-12');
    await act(async () => { await hook.result.current.resumeUpload(id); });
    uploadStatus.mockResolvedValueOnce({ success: true, result: {} });
    await act(async () => { await hook.result.current.pauseUpload(id); });
    expect(hook.result.current.files[0].finishBy).toBeUndefined();
  });

  it('leaving the page keeps the upload listed for the next visit', async () => {
    const { hook } = setup();
    await act(async () => { await hook.result.current.addFiles([mp4('a.mp4')]); });
    expect(unfinishedUploads('ch1')).toEqual([]);
    hook.unmount();
    expect(unfinishedUploads('ch1')).toHaveLength(1);
  });
});
