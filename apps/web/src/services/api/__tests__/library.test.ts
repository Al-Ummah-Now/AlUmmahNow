jest.mock('@/lib/runtime-config', () => ({
  getApiUrl: () => 'https://api.test',
}));

jest.mock('@/lib/auth/client-token', () => ({
  getClientAuthHeaders: jest.fn(async () => ({ Authorization: 'Bearer client-token' })),
}));

jest.mock('@/lib/logger-client', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { LibraryService } from '../library';
import { getClientAuthHeaders } from '@/lib/auth/client-token';

type FetchMock = jest.Mock<Promise<Partial<Response>>, [string, RequestInit?]>;

describe('LibraryService', () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as unknown as { fetch: FetchMock }).fetch = fetchMock;
    (getClientAuthHeaders as jest.Mock).mockResolvedValue({ Authorization: 'Bearer client-token' });
  });

  it('skips authenticated requests when signed out (no Authorization header)', async () => {
    (getClientAuthHeaders as jest.Mock).mockResolvedValue({});
    expect(await LibraryService.watchLater()).toBeNull();
    expect(await LibraryService.liked()).toBeNull();
    expect(await LibraryService.savedPosts()).toBeNull();
    expect(await LibraryService.isInWatchLater('v1')).toBeNull();
    expect(await LibraryService.addToWatchLater('v1')).toEqual({ ok: false, error: 'failed' });
    expect(await LibraryService.removeFromWatchLater('v1')).toEqual({ ok: false, error: 'failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
