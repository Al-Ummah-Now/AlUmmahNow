/** A stored override of the wrong kind (a list saved as one text) never breaks the public guidelines page. */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { COMMUNITY_GUIDELINES_EN } from '@al-ummah/shared-types';
import { useTranslationsQuery } from '@/hooks/useTranslationsQuery';
import { CommunityGuidelinesPage } from '..';

const mockGetTranslations = jest.fn();
jest.mock('@/lib/api/i18n', () => ({ getTranslations: (...args: unknown[]) => mockGetTranslations(...args) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: (jest.requireActual('@/hooks/useTranslationsQuery') as { useTranslationsQuery: typeof useTranslationsQuery }).useTranslationsQuery('en').data,
    lang: 'en',
    isRTL: false,
  }),
}));

const points = COMMUNITY_GUIDELINES_EN.sections.respect.points;

describe('Community guidelines with a list stored as one text', () => {
  it.each([
    ['with an override list', { overrides: ['communityGuidelines.title', 'communityGuidelines.sections.respect.points'] }],
    ['in a file without one', {}],
  ])('shows the built-in points and the edited title (%s)', async (_name, extra) => {
    mockGetTranslations.mockResolvedValue({
      version: '1.0.1',
      locale: 'en',
      updatedAt: 'x',
      translations: { communityGuidelines: { title: 'Our rules', sections: { respect: { points: points.join(',') } } } },
      ...extra,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CommunityGuidelinesPage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Our rules'));
    for (const point of points) expect(screen.getByText(point)).toBeInTheDocument();
  });
});
