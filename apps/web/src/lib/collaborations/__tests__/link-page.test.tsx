/** /studio/collaborations/{id}: where an invitation link and most collaboration notices land. */
const mockRedirect = jest.fn((to: string) => { throw new Error(`redirect ${to}`); });
jest.mock('next/navigation', () => ({ redirect: (to: string) => mockRedirect(to), notFound: () => { throw new Error('not found'); } }));
jest.mock('@/components/studio/StudioSignIn', () => ({ StudioSignIn: () => null }));
let mockSession: object | null = {};
jest.mock('@/lib/studio/server', () => ({ getStudioChannels: async () => mockSession }));
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: jest.fn() }));
const mockRead = jest.fn();
jest.mock('@/lib/api/api-client', () => ({ apiRequestServerResult: (...a: unknown[]) => mockRead(...a), buildApiUrl: (path: string) => path }));

import Page from '@/app/[locale]/studio/collaborations/[collaborationId]/page';

const open = (locale = 'en') => Page({ params: Promise.resolve({ locale, collaborationId: 'col_1' }) });
const answer = (state: string) => ({ status: 200, data: { success: true, data: { state, channel: { id: 'ch-b' } } } });

beforeEach(() => { jest.clearAllMocks(); mockSession = {}; });

it.each([['waiting', 'open=col_1'], ['accepted', 'view=joined&open=col_1'], ['declined', 'open=col_1']])('opens a %s one in the invited channel’s Studio', async (state, query) => {
  mockRead.mockResolvedValue(answer(state));
  await expect(open('ar')).rejects.toThrow(`redirect /ar/studio/ch-b/content/collaborations?${query}`);
});

it('is not found without a role on that channel, and an error when the API did not answer', async () => {
  mockRead.mockResolvedValue({ status: 404, data: null });
  await expect(open()).rejects.toThrow('not found');
  mockRead.mockResolvedValue({ status: null, data: null });
  await expect(open()).rejects.toThrow('was not read');
});

it('asks to sign in first, and comes back', async () => {
  mockSession = null;
  expect((await open()).props).toEqual({ locale: 'en', returnTo: '/en/studio/collaborations/col_1' });
  expect(mockRead).not.toHaveBeenCalled();
});
