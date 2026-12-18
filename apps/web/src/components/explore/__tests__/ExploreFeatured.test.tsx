/**
 * Explore's featured video (wiki AUN-FEED-RANKING §3.1 "Explore top"): the frame is held while it
 * loads, the API's pick is shown, and nothing is left behind when none qualifies or the API fails.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { ExploreFeatured } from '../ExploreFeatured';
import { getFeatured } from '@/lib/api/featured';

let mockLang: 'en' | 'ar' = 'en';
let mockChannel: string | null = null;
jest.mock('@/hooks/useMultiAccount', () => ({
  useOptionalMultiAccount: () => ({ user: { id: 'member', channel: mockChannel ? { id: mockChannel } : null } }),
}));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, locale: mockLang, dir: mockLang === 'ar' ? 'rtl' : 'ltr', isRTL: mockLang === 'ar' }),
}));
jest.mock('@/lib/api/featured', () => ({ getFeatured: jest.fn() }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const mockGetFeatured = getFeatured as jest.MockedFunction<typeof getFeatured>;
const video = { id: 'v9', title: 'The night journey and ascension, explained', channelName: 'Seerah Studies', thumbnailUrl: 'https://cdn.example/v9.jpg' } as never;

describe('ExploreFeatured', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    mockChannel = null;
  });

  it('holds the hero frame, then shows the picked video', async () => {
    mockGetFeatured.mockResolvedValueOnce({ video, source: 'pin' });
    const { container } = render(<ExploreFeatured />);
    expect(screen.getByTestId('home-hero-loading')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('explore-featured')).toHaveTextContent('The night journey and ascension, explained'));
    expect(container.querySelectorAll('section.home-hero')).toHaveLength(1);
    expect(mockGetFeatured).toHaveBeenCalledWith('explore', 'en');
  });

  it('reads again when the viewer switches channel', async () => {
    mockGetFeatured.mockResolvedValueOnce({ video, source: 'automatic' }).mockResolvedValueOnce({ video: null, source: 'newest' });
    const { rerender } = render(<ExploreFeatured />);
    await screen.findByTestId('explore-featured');
    mockChannel = 'studio';
    rerender(<ExploreFeatured />);
    await waitFor(() => expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument());
    expect(screen.queryByTestId('explore-featured')).not.toBeInTheDocument();
    expect(mockGetFeatured).toHaveBeenCalledTimes(2);
  });

  it('asks for the Arabic pick on the Arabic page', async () => {
    mockLang = 'ar';
    mockGetFeatured.mockResolvedValueOnce({ video, source: 'automatic' });
    render(<ExploreFeatured />);
    await screen.findByTestId('explore-featured');
    expect(mockGetFeatured).toHaveBeenCalledWith('explore', 'ar');
  });

  it.each([
    ['none qualifies', () => mockGetFeatured.mockResolvedValueOnce({ video: null, source: 'newest' })],
    ['the API could not be read', () => mockGetFeatured.mockResolvedValueOnce(undefined)],
    ['the request threw', () => mockGetFeatured.mockRejectedValueOnce(new Error('network'))],
  ])('leaves no frame behind when %s', async (_label, arrange) => {
    arrange();
    const { container } = render(<ExploreFeatured />);
    await waitFor(() => expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument());
    expect(container.querySelector('section.home-hero')).toBeNull();
  });
});
