/** The single form goes on in an earlier server upload only when that one is of the same file. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS as mockEn } from '@al-ummah/shared-types';
import VideoUpload from '..';
import { rememberUpload } from '@/lib/upload/resume-store';

const mockInitiate = jest.fn();
const mockResume = jest.fn();
const mockUploads: { videoId: string; tusSessionId: string; uploadUrl?: string }[] = [];
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockEn, lang: 'en', dir: 'ltr', isRTL: false }) }));
jest.mock('@/hooks/useCreatorAccess', () => ({ markCreatorTermsRequired: jest.fn(), refreshCreatorAccess: jest.fn() }));
jest.mock('@/lib/api/upload-client', () => ({ SIGNED_OUT_CODE: 'signed_out', initiateVideoUpload: (...a: unknown[]) => mockInitiate(...a), completeVideoUpload: jest.fn(), scheduleUploadedVideo: jest.fn() }));
jest.mock('@/lib/upload/resilient-tus', () => ({
  ...jest.requireActual('@/lib/upload/resilient-tus'),
  requestUploadResume: (...a: unknown[]) => mockResume(...a),
  ResilientUpload: class { constructor(o: never) { mockUploads.push(o); } async start() { return undefined; } async abort() { return undefined; } },
}));
jest.mock('@/lib/upload/fingerprint', () => ({
  ...jest.requireActual('@/lib/upload/fingerprint'),
  tryFileFingerprint: jest.fn(async (file: File & { hash?: string }) => (file.hash ? { name: file.name, size: file.size, lastModified: file.lastModified, hash: file.hash } : undefined)),
}));
jest.mock('@/lib/upload/picked-file', () => ({ checkPickedFile: jest.fn().mockResolvedValue({ kind: 'new' }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchUploadAuthorization: jest.fn(async () => 'Bearer t'), getClientAuthHeaders: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/version-skew/VersionSkewProvider', () => ({ useHoldReloadWhile: jest.fn() }));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ features: {} }) }));
jest.mock('@/hooks/useCategorySuggestion', () => ({ useCategorySuggestion: () => ({ suggestion: null, loading: false }) }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
jest.mock('../ThumbnailUploadSection', () => ({ ThumbnailUploadSection: () => null }));
jest.mock('../CategorySelector', () => ({ CategorySelector: () => null }));
jest.mock('../TemplateSelector', () => ({ TemplateSelector: () => null }));
jest.mock('../ScheduleDateTimeSelector', () => ({ ScheduleDateTimeSelector: () => null }));
jest.mock('../PlaylistPicker', () => ({ PlaylistPicker: () => null }));

const EARLIER = 'https://api.test/api/videos/tus/u1.v1';
const mp4 = (name: string, hash?: string, lastModified = 1) => Object.assign(new File(['abcd'], name, { type: 'video/mp4', lastModified }), { hash });
const grant = (more: object = {}) => ({ kind: 'grant', tusSessionId: 's2', tusUploadId: 'u1.v1', tusUploadFileSize: 4, ...more });

async function send(file: File, resumeVideoId?: string) {
  render(<VideoUpload channel={{ id: 'ch1', name: 'Noor' }} onUploadComplete={jest.fn()} onProgress={jest.fn()} onError={jest.fn()} onWorkChange={jest.fn()} termsAccepted={0} resumeVideoId={resumeVideoId} />);
  fireEvent.change(screen.getByTestId('upload-file-input'), { target: { files: [file] } });
  fireEvent.change(await screen.findByTestId('upload-title-en'), { target: { value: 'Lesson 7' } });
  fireEvent.click(screen.getByTestId('upload-submit'));
  await waitFor(() => expect(mockUploads).toHaveLength(1));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return mockUploads[0];
}

beforeEach(() => {
  window.localStorage.clear();
  mockUploads.length = 0;
  mockResume.mockReset();
  mockInitiate.mockReset();
});

it('"Upload again" with another file of the same size, no hash: from 0 in the same video', async () => {
  mockResume.mockResolvedValue(grant({ tusUploadFileName: 'a.mp4' }));
  const upload = await send(mp4('b.mp4'), 'v1');
  expect(upload.videoId).toBe('v1');
  expect(upload.uploadUrl).toBeUndefined();
});

it('a renamed file with the same hash goes on', async () => {
  rememberUpload(mp4('old.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER });
  mockResume.mockResolvedValue(grant({ tusUploadFileName: 'old.mp4' }));
  expect((await send(mp4('new.mp4', 'h1'), 'v1')).uploadUrl).toBe(EARLIER);
});

it('same size and name, another hash: from 0', async () => {
  rememberUpload(mp4('a.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER });
  mockResume.mockResolvedValue(grant({ tusUploadFileName: 'a.mp4' }));
  const upload = await send(mp4('a.mp4', 'h2'));
  expect(upload.videoId).toBe('v1');
  expect(upload.uploadUrl).toBeUndefined();
});

it('its own upload goes on after a new session', async () => {
  rememberUpload(mp4('a.mp4'), 'ch1', 'v1', undefined, undefined, { hash: 'h1', uploadUrl: EARLIER });
  mockResume.mockResolvedValue(grant());
  expect(await send(mp4('a.mp4', 'h1'))).toMatchObject({ videoId: 'v1', tusSessionId: 's2', uploadUrl: EARLIER });
});

it('a video handed back for this file, whose last upload was of another one: from 0', async () => {
  mockInitiate.mockResolvedValue({ success: true, result: { videoId: 'v1', tusSessionId: 's', authToken: 't', chunkSize: 1, resumable: true, reused: true, tusUploadId: 'u1.v1', tusUploadFileName: 'other.mp4' } });
  expect((await send(mp4('a.mp4', 'h1'))).uploadUrl).toBeUndefined();
});
