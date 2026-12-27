import React, { Suspense } from 'react';
import { act, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS as en } from '@/lib/i18n/translations/en';
import type { SearchPageModel } from '@/hooks/useSearchPage';
import { SearchPageBody } from '../SearchPageBody';

// The app router's own `dynamic`: jest resolves the pages router's, which never suspends
jest.mock('next/dynamic', () => jest.requireActual('next/dist/shared/lib/app-dynamic'));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang: 'en', locale: 'en', t: en }) }));
jest.mock('@/lib/api/search', () => ({ getExploreData: jest.fn().mockResolvedValue(null) }));
jest.mock('@/hooks/useOnAir', () => ({ useOnAir: () => ({ streams: [], pending: false }) }));
jest.mock('../SearchBar', () => ({ SearchBar: () => null }));
jest.mock('../SearchFilterPanel', () => ({
  ActiveFilterChips: () => null, SearchTypeChips: () => <button>Posts</button>, SearchFilterButton: () => null, SearchFilterPanel: () => null,
}));
jest.mock('../SearchResultList', () => ({ SearchResultList: () => null, SearchResultSkeleton: () => null }));
jest.mock('../SearchTranscriptMatches', () => ({ SearchTranscriptMatches: () => null }));
jest.mock('../EmptySearchSuggestions', () => ({ __esModule: true, default: () => <p>Suggestions</p> }));

const base = { status: 'loading', state: { q: 'tabs', type: 'post', sort: 'relevance' }, results: [], transcripts: [] } as unknown as SearchPageModel;
// As app/[locale]/search/page.tsx
const page = (model: SearchPageModel) => <Suspense fallback={<p>Blank page</p>}><SearchPageBody model={model} /></Suspense>;

it('stays on screen while the suggestions of an empty search load', async () => {
  const { rerender } = render(page(base));
  rerender(page({ ...base, status: 'done' } as SearchPageModel));
  expect(screen.queryByText('Blank page')).toBeNull();
  expect(screen.getByText('Posts')).toBeVisible();
  expect(screen.getByTestId('search-empty')).toBeVisible();
  await act(async () => undefined);
  expect(await screen.findByText('Suggestions')).toBeVisible();
});
