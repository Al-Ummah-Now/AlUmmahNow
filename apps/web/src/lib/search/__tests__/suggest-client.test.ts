import { fetchInitialSuggestions, fetchSuggestions } from '../suggest-client';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.example' }));

describe('suggestions of one channel', () => {
  const asked = async (run: () => Promise<unknown>) => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => [] });
    global.fetch = fetchMock as never;
    await run();
    return new URL(fetchMock.mock.calls[0][0]).searchParams.get('collaborations');
  };

  it('ask for collaborations in the search inside a channel, never in a picker', async () => {
    expect(await asked(() => fetchSuggestions('a', { channelId: 'c1', collaborations: true }))).toBe('true');
    expect(await asked(() => fetchSuggestions('a', { channelId: 'c1' }))).toBeNull();
    expect(await asked(() => fetchSuggestions('a', { collaborations: true }))).toBeNull();
    expect(await asked(() => fetchInitialSuggestions({ channelId: 'c1' }))).toBeNull();
  });
});
