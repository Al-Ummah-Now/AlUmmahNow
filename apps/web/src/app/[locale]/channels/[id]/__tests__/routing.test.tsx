/**
 * Tests for /[locale]/channels/[id] server route (ChannelPage)
 * Tests ID validation, 404 handling, canonical @handle redirects,
 * tab preloading, channel design homeLayout loading, and concurrency.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { notFound, permanentRedirect } from 'next/navigation';
import ChannelHomePage from '../page';
import { loadChannelById } from '@/lib/channel-loaders';
import { loadChannelFirstTab } from '@/lib/channels/first-tab';
import { homeLayoutFor } from '@/lib/channel-design/home-layout';
import type { Channel } from '@al-ummah/shared-types';

const mockChannelTabContent = jest.fn(
  ({ channelId, defaultTab }: { channelId: string; defaultTab: string }) => (
    <div data-testid="channel-tab-content" data-channel-id={channelId} data-default-tab={defaultTab} />
  ),
);

jest.mock('next/navigation', () => ({
  notFound: jest.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  permanentRedirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

jest.mock('@/lib/channel-loaders', () => ({
  loadChannelById: jest.fn(),
}));

jest.mock('@/lib/channels/first-tab', () => ({
  loadChannelFirstTab: jest.fn(),
}));

jest.mock('@/lib/channel-design/home-layout', () => ({
  homeLayoutFor: jest.fn(),
}));

jest.mock('@/components/ChannelTabs/ChannelTabContent', () => ({
  ChannelTabContent: (props: { channelId: string; defaultTab: string; initial?: unknown; homeLayout?: unknown }) =>
    mockChannelTabContent(props),
}));

const mockLoadChannelById = loadChannelById as jest.MockedFunction<typeof loadChannelById>;
const mockLoadChannelFirstTab = loadChannelFirstTab as jest.MockedFunction<typeof loadChannelFirstTab>;
const mockHomeLayoutFor = homeLayoutFor as jest.MockedFunction<typeof homeLayoutFor>;
const mockNotFound = notFound as jest.MockedFunction<typeof notFound>;
const mockPermanentRedirect = permanentRedirect as jest.MockedFunction<typeof permanentRedirect>;

const createMockChannel = (overrides?: Partial<Channel>): Channel => ({
  id: 'test-channel-id',
  userId: 'test-user-id',
  name: 'Test Channel',
  nameLocalized: { en: 'Test Channel', ar: 'قناة اختبار' },
  description: 'Test channel description',
  descriptionLocalized: { en: 'Test channel description', ar: 'وصف قناة الاختبار' },
  avatarUrl: 'https://example.com/avatar.jpg',
  coverUrl: 'https://example.com/cover.jpg',
  isMain: true,
  subscribersCount: 1000,
  videosCount: 50,
  dateCreated: '2024-01-01T00:00:00Z',
  dateModified: '2024-01-01T00:00:00Z',
  createdAt: '2024-01-01T00:00:00Z',
  ...overrides,
});

describe('Channel Routing - /[locale]/channels/[id]', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadChannelFirstTab.mockResolvedValue({ defaultTab: 'home', initial: {} } as never);
    mockHomeLayoutFor.mockResolvedValue(null as never);
  });

  it('renders ChannelTabContent for a valid public channel', async () => {
    const channel = createMockChannel();
    mockLoadChannelById.mockResolvedValue(channel);

    const params = Promise.resolve({ locale: 'en', id: 'test-channel-id' });
    render(await ChannelHomePage({ params }));

    const content = screen.getByTestId('channel-tab-content');
    expect(content).toHaveAttribute('data-channel-id', 'test-channel-id');
    expect(content).toHaveAttribute('data-default-tab', 'home');
    expect(mockLoadChannelById).toHaveBeenCalledWith('test-channel-id');
    expect(mockLoadChannelFirstTab).toHaveBeenCalledWith('test-channel-id', undefined);
    expect(mockHomeLayoutFor).toHaveBeenCalledWith(channel, 'en');
  });

  it('calls notFound when channel does not exist', async () => {
    mockLoadChannelById.mockResolvedValue(null);

    const params = Promise.resolve({ locale: 'en', id: 'non-existent-id' });
    await expect(ChannelHomePage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mockNotFound).toHaveBeenCalled();
  });

  it('calls notFound for an invalid channel ID format without loading data', async () => {
    const params = Promise.resolve({ locale: 'en', id: 'invalid@id!' });
    await expect(ChannelHomePage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mockNotFound).toHaveBeenCalled();
    expect(mockLoadChannelById).not.toHaveBeenCalled();
  });

  it('redirects permanently to /{locale}/@{handle} when the channel has a handle', async () => {
    mockLoadChannelById.mockResolvedValue(createMockChannel({ handle: 'mychannel' } as Partial<Channel>));

    const params = Promise.resolve({ locale: 'en', id: 'test-channel-id' });
    const searchParams = Promise.resolve({ tab: 'videos' });
    await expect(ChannelHomePage({ params, searchParams })).rejects.toThrow('NEXT_REDIRECT:/en/@mychannel?tab=videos');
    expect(mockPermanentRedirect).toHaveBeenCalledWith('/en/@mychannel?tab=videos');
  });

  it('passes deep-linked tab searchParam to loadChannelFirstTab', async () => {
    mockLoadChannelById.mockResolvedValue(createMockChannel());
    mockLoadChannelFirstTab.mockResolvedValue({ defaultTab: 'videos', initial: { tab: 'videos' } } as never);

    const params = Promise.resolve({ locale: 'en', id: 'test-channel-id' });
    const searchParams = Promise.resolve({ tab: 'videos' });
    render(await ChannelHomePage({ params, searchParams }));

    expect(mockLoadChannelFirstTab).toHaveBeenCalledWith('test-channel-id', 'videos');
    expect(screen.getByTestId('channel-tab-content')).toHaveAttribute('data-default-tab', 'videos');
  });

  it('passes Arabic locale to homeLayoutFor', async () => {
    const channel = createMockChannel();
    const layout = { sections: [] };
    mockLoadChannelById.mockResolvedValue(channel);
    mockHomeLayoutFor.mockResolvedValue(layout as never);

    const params = Promise.resolve({ locale: 'ar', id: 'test-channel-id' });
    render(await ChannelHomePage({ params }));

    expect(mockHomeLayoutFor).toHaveBeenCalledWith(channel, 'ar');
    expect(mockChannelTabContent).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'test-channel-id', homeLayout: layout }),
    );
  });

  it('handles missing description, avatarUrl, and coverUrl gracefully', async () => {
    mockLoadChannelById.mockResolvedValue(
      createMockChannel({
        description: undefined,
        descriptionLocalized: undefined,
        avatarUrl: undefined,
        coverUrl: undefined,
      }),
    );

    const params = Promise.resolve({ locale: 'en', id: 'test-channel-id' });
    render(await ChannelHomePage({ params }));

    expect(screen.getByTestId('channel-tab-content')).toBeInTheDocument();
  });

  it('propagates API errors cleanly', async () => {
    mockLoadChannelById.mockRejectedValue(new Error('Network error'));

    const params = Promise.resolve({ locale: 'en', id: 'test-channel-id' });
    await expect(ChannelHomePage({ params })).rejects.toThrow('Network error');
  });

  it('fetches channel data once per render and supports concurrent renders', async () => {
    mockLoadChannelById.mockResolvedValue(createMockChannel());

    const [result1, result2] = await Promise.all([
      ChannelHomePage({ params: Promise.resolve({ locale: 'en', id: 'channel-1' }) }),
      ChannelHomePage({ params: Promise.resolve({ locale: 'en', id: 'channel-2' }) }),
    ]);

    expect(result1).toBeTruthy();
    expect(result2).toBeTruthy();
    expect(mockLoadChannelById).toHaveBeenCalledTimes(2);
    expect(mockLoadChannelById).toHaveBeenCalledWith('channel-1');
    expect(mockLoadChannelById).toHaveBeenCalledWith('channel-2');
  });
});
