/** What stands above the editor's preview is read with the page; what fails is left to the browser. */
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: jest.fn(async () => ({ userId: 'u1', accessToken: 'token' })) }));
import { NO_FEATURES } from '@al-ummah/shared-types';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { loadEditorFirstData } from '../editor-first-data';

const answer = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
const list = { revision: 'r1', limit: 10, collaborators: [] };
const check = { state: 'checking' };

it('reads the collaborators, the kids check and the category suggestion as the caller', async () => {
  const get = jest.fn(async (url: string) => answer(url.includes('collaborators') ? { success: true, data: list } : url.includes('kids-check') ? { success: true, result: check } : { success: true, result: { status: 'done' } }));
  expect(await loadEditorFirstData('v1', 'c1', { ...NO_FEATURES, collaborations: true, aiCategorySuggest: true }, get as never)).toEqual({ collaborators: list, kidsCheck: check, categorySuggestion: { status: 'done' } });
  expect(get).toHaveBeenCalledWith(expect.stringContaining('/api/videos/v1/collaborators'), expect.objectContaining({ headers: { Authorization: 'Bearer token', channelId: 'c1' } }));
});

it('asks nothing for what is off, and leaves out what fails', async () => {
  const get = jest.fn(async () => answer(null, false));
  expect(await loadEditorFirstData('v1', 'c1', NO_FEATURES, get as never)).toEqual({ collaborators: undefined, kidsCheck: undefined, categorySuggestion: undefined });
  expect(get).toHaveBeenCalledTimes(1);
  jest.mocked(getServerAuthContext).mockResolvedValueOnce(null);
  expect(await loadEditorFirstData('v1', 'c1', NO_FEATURES, get as never)).toEqual({});
});
