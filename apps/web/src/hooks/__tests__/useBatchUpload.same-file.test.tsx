/** A batch file goes on in an earlier server upload only when that one is of the same file: otherwise the video would be a mix of two. */
import { renderHook, act } from '@testing-library/react';
import { EN_TRANSLATIONS, type TusConfig } from '@al-ummah/shared-types';

const mockCreated: TusConfig[] = [];
jest.mock('@/lib/upload/TusParallelManager', () => ({
  TusParallelManager: jest.fn().mockImplementation(() => ({
    setConcurrencyLimit: jest.fn(), start: jest.fn(async () => undefined), pause: jest.fn(), resume: jest.fn(), cancel: jest.fn(), clearAll: jest.fn(), hasUpload: () => false,
    createUpload: jest.fn((_id: string, _file: File, config: TusConfig) => mockCreated.push(config)),
  })),
}));
jest.mock('@/lib/api/upload-client', () => ({ SIGNED_OUT_CODE: 'signed_out', initiateBatchUpload: jest.fn(), completeVideoUpload: jest.fn(), getVideoUploadStatus: jest.fn(async () => ({ success: false })) }));
jest.mock('@/lib/upload/resilient-tus', () => ({ ...jest.requireActual('@/lib/upload/resilient-tus'), requestUploadResume: jest.fn() }));
jest.mock('@/lib/upload/fingerprint', () => ({
  ...jest.requireActual('@/lib/upload/fingerprint'),
  tryFileFingerprint: jest.fn(async (file: File & { hash?: string }) => (file.hash ? { name: file.name, size: file.size, lastModified: file.lastModified, hash: file.hash } : undefined)),
}));
jest.mock('@/lib/auth/client-token', () => ({ fetchUploadAuthorization: jest.fn(async () => 'Bearer t') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/version-skew/VersionSkewProvider', () => ({ useHoldReloadWhile: jest.fn() }));
jest.mock('@/lib/version-skew/recovery', () => ({ holdReload: () => () => undefined, recoverFromVersionSkew: jest.fn(() => false) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: EN_TRANSLATIONS, lang: 'en' }) }));
jest.mock('@/hooks/useCreatorAccess', () => ({ refreshCreatorAccess: jest.fn(), markCreatorTermsRequired: jest.fn() }));

import { useBatchUpload } from '../useBatchUpload';
import { initiateBatchUpload } from '@/lib/api/upload-client';
import { findRememberedUpload, rememberUpload } from '@/lib/upload/resume-store';
import { requestUploadResume } from '@/lib/upload/resilient-tus';

const resume = requestUploadResume as jest.Mock;
const initiate = initiateBatchUpload as jest.Mock;
const EARLIER = 'https://api.test/api/videos/tus/u1.v1';
const mp4 = (name: string, hash?: string, lastModified = 1) => Object.assign(new File(['abcd'], name, { type: 'video/mp4', lastModified }), { hash });
const grant = (more: object = {}) => ({ kind: 'grant', tusSessionId: 's2', tusUploadId: 'u1.v1', tusUploadFileSize: 4, ...more });

async function send(file: File) {
  const { result } = renderHook(() => useBatchUpload({ channelId: 'ch1', sharedMetadata: {} } as Parameters<typeof useBatchUpload>[0]));
  await act(async () => { await result.current.addFiles([file]); });
  await act(async () => { await result.current.startUpload(); });
  expect(mockCreated).toHaveLength(1);
  return mockCreated[0];
}

beforeEach(() => {
  window.localStorage.clear();
  mockCreated.length = 0;
  resume.mockReset();
  initiate.mockReset();
});

it('same size, another name, no hash: from 0 in the same video', async () => {
  rememberUpload(mp4('b.mp4'), 'ch1', 'v1');
  resume.mockResolvedValue(grant({ tusUploadFileName: 'a.mp4' }));
  const config = await send(mp4('b.mp4'));
  expect(config.metadata?.videoId).toBe('v1');
  expect(config.uploadUrl).toBeUndefined();
});

it('a renamed file with the same hash goes on', async () => {
  rememberUpload(mp4('old.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER });
  rememberUpload(mp4('new.mp4'), 'ch1', 'v1');
  resume.mockResolvedValue(grant({ tusUploadFileName: 'old.mp4' }));
  expect((await send(mp4('new.mp4', 'h1'))).uploadUrl).toBe(EARLIER);
});

it('same size and name, another hash: from 0, and the new content is what is remembered', async () => {
  rememberUpload(mp4('a.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER, savedBytes: 2 });
  resume.mockResolvedValue(grant({ tusUploadFileName: 'a.mp4' }));
  const file = mp4('a.mp4', 'h2');
  expect((await send(file)).uploadUrl).toBeUndefined();
  const kept = findRememberedUpload(file, 'ch1');
  expect(kept).toMatchObject({ videoId: 'v1', hash: 'h2' });
  expect(kept?.uploadUrl).toBeUndefined();
  expect(kept?.savedBytes).toBe(0);
});

it('its own upload goes on after a new session', async () => {
  rememberUpload(mp4('a.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER });
  resume.mockResolvedValue(grant());
  const config = await send(mp4('a.mp4', 'h1'));
  expect(config).toMatchObject({ uploadUrl: EARLIER, metadata: { tusSessionId: 's2', videoId: 'v1' } });
});

it('a video handed back for this file, whose last upload was of another one: from 0', async () => {
  initiate.mockResolvedValue({ success: true, result: [{ videoId: 'v1', tusSessionId: 's', expiresAt: '', chunkSize: 1, resumable: true, reused: true, tusUploadId: 'u1.v1', tusUploadFileName: 'other.mp4' }] });
  expect((await send(mp4('a.mp4', 'h1'))).uploadUrl).toBeUndefined();
});
