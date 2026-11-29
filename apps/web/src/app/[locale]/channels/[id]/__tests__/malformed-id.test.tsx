/** @jest-environment node */
import ChannelLayout, { generateMetadata } from '../layout';
import ChannelPage from '../page';
import { loadChannelById } from '@/lib/channel-loaders';
import { loadChannelFirstTab } from '@/lib/channels/first-tab';

jest.mock('next/navigation', () => jest.requireActual('next/navigation'));

jest.mock('@/lib/channel-loaders', () => ({ loadChannelById: jest.fn() }));
jest.mock('@/lib/channels/first-tab', () => ({ loadChannelFirstTab: jest.fn() }));
jest.mock('@/lib/channel-utils', () => ({ getCurrentUserId: jest.fn() }));
jest.mock('@/components/Channel/ChannelPageShell', () => ({ ChannelPageShell: () => null }));
jest.mock('@/components/ChannelTabs/ChannelTabContent', () => ({ ChannelTabContent: () => null }));

const CHANNEL_ID = '3748d513-1804-457e-a71d-0e860045c96b';
const NOT_FOUND = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };

beforeEach(() => jest.clearAllMocks());

it.each(['%5C', '%255C'])('returns 404 for /en/channels/:id%s before making API calls', async (suffix) => {
  const url = new URL(`https://example.test/en/channels/${CHANNEL_ID}${suffix}`);
  const [, locale, , segment] = url.pathname.split('/');
  const params = Promise.resolve({ locale, id: decodeURIComponent(segment) });

  await expect(ChannelPage({ params })).rejects.toMatchObject(NOT_FOUND);
  await expect(ChannelLayout({ params, children: null })).rejects.toMatchObject(NOT_FOUND);
  await expect(generateMetadata({ params })).rejects.toMatchObject(NOT_FOUND);
  expect(loadChannelById).not.toHaveBeenCalled();
  expect(loadChannelFirstTab).not.toHaveBeenCalled();
});

it('returns the usual 404 for a well-formed ID that does not exist', async () => {
  jest.mocked(loadChannelById).mockResolvedValue(null);
  const params = Promise.resolve({ locale: 'en', id: CHANNEL_ID });

  await expect(ChannelPage({ params })).rejects.toMatchObject(NOT_FOUND);
  expect(loadChannelById).toHaveBeenCalledWith(CHANNEL_ID);
});
