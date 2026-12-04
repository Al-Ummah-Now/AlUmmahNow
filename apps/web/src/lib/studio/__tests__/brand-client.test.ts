import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getBrandKit, removeStudioAsset, uploadStudioAsset } from '../brand-client';

jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://videos-api.example.test/' }));

const fetchMock = jest.fn();
const originalFetch = global.fetch;
const json = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body });

beforeEach(() => {
  jest.resetAllMocks();
  global.fetch = fetchMock;
  jest.mocked(fetchClientAuthToken).mockResolvedValue('session-token');
});

afterAll(() => { global.fetch = originalFetch; });

it('uses the route channel on the initial request and the token refresh retry', async () => {
  fetchMock.mockResolvedValueOnce(json(401, {})).mockResolvedValueOnce(json(200, { success: true, data: { kit: {}, canEdit: false } }));
  jest.mocked(fetchClientAuthToken).mockResolvedValueOnce('old-token').mockResolvedValueOnce('fresh-token');
  await expect(getBrandKit('selected-channel')).resolves.toMatchObject({ canEdit: false });
  expect(fetchClientAuthToken).toHaveBeenNthCalledWith(2, true);
  for (const [index, [url, init]] of fetchMock.mock.calls.entries()) {
    expect(url).toBe('https://videos-api.example.test/api/studio/brand-kit');
    expect(init.headers.get('channelId')).toBe('selected-channel');
    expect(init.headers.get('Authorization')).toBe(index === 0 ? 'Bearer old-token' : 'Bearer fresh-token');
  }
});

it('uploads raw bytes and exposes library limits returned by api-videos', async () => {
  fetchMock.mockResolvedValueOnce(json(409, { success: false, error: 'library_full' }));
  const file = new File(['sample'], 'sample.png', { type: 'image/png' });
  await expect(uploadStudioAsset('selected-channel', file, 'Logo & mark')).rejects.toMatchObject({ status: 409, code: 'library_full' });
  const [[url, init]] = fetchMock.mock.calls;
  expect(url).toBe('https://videos-api.example.test/api/studio/assets?name=Logo+%26+mark');
  expect(init).toMatchObject({ method: 'POST', body: file });
  expect(init.headers.get('Content-Type')).toBe('application/octet-stream');
});

it('preserves authorization failures for owner-only mutations', async () => {
  fetchMock.mockResolvedValueOnce(json(403, { success: false, error: 'forbidden' }));
  await expect(removeStudioAsset('selected-channel', 'asset')).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  expect(fetchMock.mock.calls[0]?.[1].method).toBe('DELETE');
});
