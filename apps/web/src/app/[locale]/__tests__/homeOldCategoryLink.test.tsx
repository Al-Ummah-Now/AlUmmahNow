/**
 * The server page (page.tsx) with ?category= in the address: the category's first page goes to the client, but not
 * while the categories are hidden from viewers, whatever the API still answers for that category.
 */
import { render } from '@testing-library/react';

jest.mock('next/headers', () => ({ headers: jest.fn(async () => new Headers({ host: 'videos.alummahnow.net' })) }));
const mockProps = jest.fn();
jest.mock('../HomePageClient', () => ({ __esModule: true, default: (props: unknown) => { mockProps(props); return null; } }));
jest.mock('@/lib/live/on-air-server', () => ({ getOnAir: async () => [] }));
jest.mock('@/lib/api/discovery-home', () => ({ getHomeRails: async () => [] }));
jest.mock('@/lib/api/home-library', () => ({ getHomeLibrary: async () => null }));
jest.mock('@/lib/api/featured', () => ({ getFeatured: async () => null }));
jest.mock('@/lib/api/videos', () => ({ fetchVideosWithPagination: async () => ({ data: [{ id: 'feed1', title: 'Feed' }], cursor: '' }) }));
jest.mock('@/lib/api/sections', () => ({ getCategoryVideos: async () => ({ data: [{ id: 'fiqh1', title: 'Fiqh' }], cursor: null }) }));

import HomePage from '../page';

const FIQH = { value: 'fiqh', label: { en: 'Fiqh', ar: 'الفقه' }, retired: false };
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

async function open(locale: string, result: unknown) {
  mockProps.mockClear();
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, result }) })) as never;
  render(await HomePage({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ category: 'fiqh' }) }));
  expect(String((global.fetch as jest.Mock).mock.calls[0][0])).toMatch(/\/api\/categories$/);
  return mockProps.mock.calls[0][0];
}

describe.each(['en', 'ar'])('an old link with a category (%s)', (locale) => {
  it('on: the chips and the first page of the category', async () => {
    const props = await open(locale, { categories: [FIQH], hidden: false });
    expect(props.initialCategories).toEqual([FIQH]);
    expect(props.initialCategoryPage).toMatchObject({ category: 'fiqh', page: { data: [{ id: 'fiqh1' }] } });
  });

  it('hidden: the plain Home, without chips or the category', async () => {
    const props = await open(locale, { categories: [], hidden: true });
    expect(props.initialCategories).toEqual([]);
    expect(props.initialCategoryPage).toBeUndefined();
    expect(props.initialPage.data).toMatchObject([{ id: 'feed1' }]);
  });
});
