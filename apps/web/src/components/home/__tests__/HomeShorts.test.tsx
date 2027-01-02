/** The row of Shorts on Home (wiki AUN-FEED-RANKING §10.2): its place, when there is none, and who sees which. */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { HomeRails } from '../HomeRails';
import type { HomeRail } from '@/lib/discovery/home-rails';

const mockLang = { lang: 'en' as 'en' | 'ar' };
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const ar = mockLang.lang === 'ar';
    return {
      t: ar ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang.lang, dir: ar ? 'rtl' : 'ltr', isRTL: ar,
    };
  },
}));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }) }));
jest.mock('@/components/videoCard/index', () => ({ __esModule: true, default: (v: { id: string; title: string; tall?: boolean }) => <a data-testid={v.tall ? 'short' : 'card'}>{v.title}</a> }));
jest.mock('@/components/videoCard/rtl/index', () => ({ __esModule: true, default: (v: { title: string }) => <a data-testid="card">{v.title}</a> }));
const mockBlocked = new Set<string>();
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({
  useViewerBlocks: () => ({ filter: (items: unknown[], of: (v: unknown) => { channelId?: string }) => items.filter((v) => !mockBlocked.has(of(v).channelId ?? '')) }),
}));

const videos = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, title: `${prefix} ${i}`, channelId: i < 2 ? 'c1' : 'c2', views: 0 })) as never[];
const rails: HomeRail[] = ['trending', 'featured'].map((key) => ({ key, rail: key, info: { mode: 'featured', label: key === 'trending' ? 'new_this_week' : 'featured', signalItems: 0, computedAt: '' }, data: videos(key, 4) }) as HomeRail);
const headings = () => screen.getAllByRole('region').map((r) => within(r).getByRole('heading').textContent);

beforeEach(() => {
  mockLang.lang = 'en';
  mockBlocked.clear();
});

describe('the row of Shorts', () => {
  it('stands after the first row of videos', () => {
    render(<HomeRails rails={rails} shorts={videos('s', 12)} />);
    expect(headings()).toEqual(['New this week', 'Shorts', 'Recommended']);
    const row = screen.getByRole('region', { name: 'Shorts' });
    expect(within(row).getAllByTestId('short').map((s) => s.textContent)).toEqual(Array.from({ length: 12 }, (_, i) => `s ${i}`));
    expect(within(row).getByRole('link', { name: 'See all: Shorts' })).toHaveAttribute('href', '/en/shorts');
    expect(within(row).getByRole('button', { name: 'Previous Shorts' })).toBeDisabled();
  });

  it('stands alone without rows of videos', () => {
    render(<HomeRails rails={[]} shorts={videos('s', 4)} />);
    expect(headings()).toEqual(['Shorts']);
    expect(screen.getByTestId('home-rails')).toBeVisible();
  });

  it('has its Arabic words', () => {
    mockLang.lang = 'ar';
    render(<HomeRails rails={rails} shorts={videos('s', 5)} />);
    const row = screen.getByRole('region', { name: 'المقاطع القصيرة' });
    expect(within(row).getByRole('link', { name: 'عرض الكل: المقاطع القصيرة' })).toHaveAttribute('href', '/ar/shorts');
    expect(within(row).getByRole('button', { name: 'مقاطع قصيرة أخرى' })).toBeInTheDocument();
  });

  it('is there with four and not with three, and leaves no gap', () => {
    const { rerender } = render(<HomeRails rails={[]} shorts={videos('s', 4)} />);
    expect(screen.getAllByTestId('short')).toHaveLength(4);
    rerender(<HomeRails key="other" rails={[]} shorts={videos('s', 3)} />);
    expect(screen.queryByTestId('home-shorts')).toBeNull();
    expect(screen.getByTestId('home-rails')).not.toBeVisible();
  });

  it('counts what is left after blocked channels', () => {
    mockBlocked.add('c1');
    const { unmount } = render(<HomeRails rails={rails} shorts={videos('s', 5)} />);
    expect(screen.queryByTestId('home-shorts')).toBeNull();
    unmount();
    render(<HomeRails rails={rails} shorts={videos('s', 6)} />);
    expect(screen.getAllByTestId('short').map((s) => s.textContent)).toEqual(['s 2', 's 3', 's 4', 's 5']);
  });

  it('keeps its place while it is read', () => {
    render(<HomeRails rails={rails} shortsPending />);
    expect(screen.getByTestId('home-shorts-loading')).toHaveAttribute('aria-hidden', 'true');
    expect(headings()).toEqual(['New this week', 'Recommended']);
  });
});
