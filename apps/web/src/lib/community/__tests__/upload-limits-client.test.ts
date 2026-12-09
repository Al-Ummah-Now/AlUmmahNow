/**
 * Community post upload sizes come from the admin setting (#1430): the forms read
 * GET /api/community/upload-limits once a minute and fall back to the built-in defaults.
 */
import { COMMUNITY_UPLOAD_LIMITS } from '@al-ummah/shared-types';
import { loadCommunityUploadLimits, resetCommunityUploadLimits } from '../upload-limits-client';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const MB = 1024 * 1024;
const answer = (body: unknown, ok = true) =>
  jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as typeof fetch;

beforeEach(() => resetCommunityUploadLimits());

describe('loadCommunityUploadLimits', () => {
  it('uses the admin-set sizes in MB', async () => {
    const fetchImpl = answer({ success: true, result: { imageMb: 8, gifMb: 20 } });
    await expect(loadCommunityUploadLimits(fetchImpl, 1_000)).resolves.toEqual({ imageBytes: 8 * MB, gifBytes: 20 * MB });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/community/upload-limits');
  });

  it('keeps the defaults when the answer fails or is not usable', async () => {
    await expect(loadCommunityUploadLimits(answer({}, false), 1_000)).resolves.toEqual(COMMUNITY_UPLOAD_LIMITS);
    resetCommunityUploadLimits();
    await expect(loadCommunityUploadLimits(answer({ result: { imageMb: 'x', gifMb: 2 } }), 1_000)).resolves.toEqual(COMMUNITY_UPLOAD_LIMITS);
    resetCommunityUploadLimits();
    const throwing = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    await expect(loadCommunityUploadLimits(throwing, 1_000)).resolves.toEqual(COMMUNITY_UPLOAD_LIMITS);
  });

  it('asks once a minute', async () => {
    const fetchImpl = answer({ result: { imageMb: 3, gifMb: 4 } });
    await loadCommunityUploadLimits(fetchImpl, 1_000);
    await loadCommunityUploadLimits(fetchImpl, 30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await loadCommunityUploadLimits(fetchImpl, 62_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
