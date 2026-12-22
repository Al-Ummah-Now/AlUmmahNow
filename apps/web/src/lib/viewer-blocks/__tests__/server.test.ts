/**
 * The headers the web's server sends with a public list read (wiki AUN-VIEWER-BLOCKS): the token signed in,
 * this device's list as X-Viewer-Blocks signed out, so api-videos leaves blocked channels out before the page
 * renders. Ids are synthetic.
 */
import { decodeNotInterested, decodeViewerBlocks, encodeNotInterested, NOT_INTERESTED_HEADER, VIEWER_BLOCKS_HEADER } from '@al-ummah/shared-types';
import { encodeGuestBlocks, GUEST_BLOCKS_COOKIE } from '../cookie';

const mockAuth = jest.fn();
const mockCookie = jest.fn();
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: () => mockAuth() }));
jest.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => mockCookie(name) }) }));
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), debug: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import { guestBlockHeaders, viewerBlockHeaders } from '../server';

const CHANNEL = 'ch-synthetic-1';
const USER = '0f8fad5b-d9cb-469f-a165-70867728950e';

beforeEach(() => {
  mockAuth.mockReset();
  mockCookie.mockReset();
});

it('sends the token when signed in', async () => {
  mockAuth.mockResolvedValue({ userId: 'u1', accessToken: 'tok' });
  mockCookie.mockReturnValue({ value: encodeGuestBlocks([{ kind: 'channel', id: CHANNEL }]) });
  expect(await viewerBlockHeaders()).toEqual({ Authorization: 'Bearer tok' });
});

it("sends this device's list signed out, re-encoded from the cookie", async () => {
  mockAuth.mockResolvedValue(null);
  mockCookie.mockImplementation((name: string) => (name === GUEST_BLOCKS_COOKIE ? { value: encodeGuestBlocks([{ kind: 'channel', id: CHANNEL }, { kind: 'user', id: USER }]) } : undefined));
  const headers = await viewerBlockHeaders();
  expect(decodeViewerBlocks(headers[VIEWER_BLOCKS_HEADER])).toEqual([{ kind: 'channel', id: CHANNEL }, { kind: 'user', id: USER }]);
});

it('sends nothing for a guest without blocks or with a broken cookie', async () => {
  mockAuth.mockResolvedValue(null);
  mockCookie.mockReturnValue(undefined);
  expect(await guestBlockHeaders()).toEqual({});
  mockCookie.mockReturnValue({ value: '%%%' });
  expect(await guestBlockHeaders()).toEqual({});
});

it('sends the videos a guest is not interested in, with or without blocks (Epic 29.11)', async () => {
  mockAuth.mockResolvedValue(null);
  mockCookie.mockImplementation((name: string) => (name === 'aun_ni' ? { value: encodeNotInterested([USER]) } : undefined));
  const headers = await guestBlockHeaders();
  expect(Object.keys(headers)).toEqual([NOT_INTERESTED_HEADER]);
  expect(decodeNotInterested(headers[NOT_INTERESTED_HEADER])).toEqual([USER]);
});
