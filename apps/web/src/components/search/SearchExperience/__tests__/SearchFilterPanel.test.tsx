/**
 * Search v2 filter UI (Story 29.8): type chips, filter panel and active chips
 * in English (LTR) and Arabic (RTL).
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS as en } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS as ar } from '@/lib/i18n/translations/ar';
import { parseSearchParams } from '@/lib/search/url-state';
import { FALLBACK_CATEGORIES, FIRST_ANSWER_WAIT_MS, loadCategories, resetCategoriesForTests } from '@/lib/api/categories';
import { ActiveFilterChips, SearchFilterButton, SearchFilterPanel, SearchTypeChips } from '../SearchFilterPanel';

const mockLanguage = { t: en, lang: 'en', locale: 'en', isRTL: false, dir: 'ltr' };
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => mockLanguage }));

function useLocale(locale: 'en' | 'ar') {
  Object.assign(mockLanguage, locale === 'ar'
    ? { t: ar, lang: 'ar', locale: 'ar', isRTL: true, dir: 'rtl' }
    : { t: en, lang: 'en', locale: 'en', isRTL: false, dir: 'ltr' });
}

/** The API's answer: the categories, hidden from viewers or not */
const answer = (hidden: boolean) =>
  loadCategories(Date.now(), (async () => ({ ok: true, json: async () => ({ result: { categories: FALLBACK_CATEGORIES, hidden } }) })) as unknown as typeof fetch);
beforeEach(() => answer(false));
afterEach(() => resetCategoriesForTests());

describe.each(['en', 'ar'] as const)('categories hidden from viewers (%s)', (locale) => {
  beforeEach(async () => {
    useLocale(locale);
    resetCategoriesForTests();
    await answer(true);
  });
  afterEach(() => useLocale('en'));

  it('the panel has every filter but the category, heading included', () => {
    render(<SearchFilterPanel state={parseSearchParams(null)} open onOpenChange={jest.fn()} onChange={jest.fn()} onClear={jest.fn()} />);
    expect(screen.queryByTestId('search-filter-category')).toBeNull();
    expect(screen.queryByText((locale === 'ar' ? ar : en).search.category)).toBeNull();
    expect(screen.getByTestId('search-filter-date-week')).toBeInTheDocument();
  });
});

describe('SearchTypeChips', () => {
  afterEach(() => useLocale('en'));

  it('marks the selected type and reports changes', () => {
    const onChange = jest.fn();
    render(<SearchTypeChips state={parseSearchParams(new URLSearchParams('type=channel'))} onChange={onChange} />);
    expect(screen.getByTestId('search-type-channel')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('search-type-all')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('search-type-post'));
    expect(onChange).toHaveBeenCalledWith('post');
    fireEvent.click(screen.getByTestId('search-type-all'));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('renders Arabic labels', () => {
    useLocale('ar');
    render(<SearchTypeChips state={parseSearchParams(null)} onChange={jest.fn()} />);
    expect(screen.getByTestId('search-type-video')).toHaveTextContent(ar.search.typeVideos);
    expect(screen.getByTestId('search-type-all')).toHaveTextContent('الكل');
  });
});

describe('SearchFilterPanel', () => {
  it('applies filters immediately and hides duration for non-video types', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <SearchFilterPanel state={parseSearchParams(null)} open onOpenChange={jest.fn()} onChange={onChange} onClear={jest.fn()} />,
    );
    fireEvent.click(screen.getByTestId('search-filter-duration-long'));
    expect(onChange).toHaveBeenCalledWith({ duration: 'long' });
    fireEvent.click(screen.getByTestId('search-filter-date-week'));
    expect(onChange).toHaveBeenCalledWith({ date: 'week' });
    fireEvent.change(screen.getByTestId('search-filter-category'), { target: { value: 'quran_tafsir' } });
    expect(onChange).toHaveBeenCalledWith({ category: 'quran_tafsir' });
    fireEvent.click(screen.getByTestId('search-filter-verified'));
    expect(onChange).toHaveBeenCalledWith({ verified: true });

    rerender(<SearchFilterPanel state={parseSearchParams(new URLSearchParams('type=channel'))} open onOpenChange={jest.fn()} onChange={onChange} onClear={jest.fn()} />);
    expect(screen.queryByTestId('search-filter-duration-long')).toBeNull();
  });

  it('closes on Escape and renders nothing when closed', () => {
    const onOpenChange = jest.fn();
    const { rerender } = render(<SearchFilterPanel state={parseSearchParams(null)} open onOpenChange={onOpenChange} onChange={jest.fn()} onClear={jest.fn()} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    rerender(<SearchFilterPanel state={parseSearchParams(null)} open={false} onOpenChange={onOpenChange} onChange={jest.fn()} onClear={jest.fn()} />);
    expect(screen.queryByTestId('search-filter-panel')).toBeNull();
  });

  it('shows the number of active filters on the toggle', () => {
    render(<SearchFilterButton state={parseSearchParams(new URLSearchParams('date=today&verified=true&sort=date'))} open={false} onOpenChange={jest.fn()} />);
    expect(screen.getByTestId('search-filters-count')).toHaveTextContent('3');
  });
});

describe('ActiveFilterChips', () => {
  afterEach(() => useLocale('en'));

  it('lists removable chips with accessible names', () => {
    const onRemove = jest.fn();
    render(<ActiveFilterChips state={parseSearchParams(new URLSearchParams('date=today&channelId=c1'))} channelName="Seerah Studies" onRemove={onRemove} />);
    expect(screen.getByTestId('active-filter-channelId')).toHaveTextContent('In channel: Seerah Studies');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Today' }));
    expect(onRemove).toHaveBeenCalledWith('date');
  });

  it('localises chip labels in Arabic', () => {
    useLocale('ar');
    render(<ActiveFilterChips state={parseSearchParams(new URLSearchParams('category=fiqh'))} onRemove={jest.fn()} />);
    expect(screen.getByTestId('active-filter-category')).toHaveTextContent('الفقه');
  });
});

describe.each(['en', 'ar'] as const)('the category of the search as a chip (%s)', (locale) => {
  const label = FALLBACK_CATEGORIES.find((c) => c.value === 'quran_tafsir')!.label[locale];
  const request = (reply: () => Promise<unknown>) => loadCategories(Date.now(), reply as unknown as typeof fetch);
  const show = (query = 'q=x&category=quran_tafsir&date=week') => {
    const state = parseSearchParams(new URLSearchParams(query));
    render(<><SearchFilterButton state={state} open={false} onOpenChange={jest.fn()} /><ActiveFilterChips state={state} onRemove={jest.fn()} /></>);
  };
  const chip = () => screen.queryByTestId('active-filter-category')?.textContent ?? null;
  const count = () => screen.getByTestId('search-filters-count').textContent;

  beforeEach(() => {
    useLocale(locale);
    resetCategoriesForTests();
  });
  afterEach(() => {
    jest.useRealTimers();
    useLocale('en');
  });

  it('neither shown nor counted while the first answer is on its way; by its name after the wait', () => {
    jest.useFakeTimers();
    void request(() => new Promise(() => undefined));
    show();
    expect([chip(), count()]).toEqual([null, '1']);
    act(() => { jest.advanceTimersByTime(FIRST_ANSWER_WAIT_MS); });
    expect([chip(), count()]).toEqual([label, '2']);
  });

  it('the list cannot be read: the name from the built-in list', async () => {
    await request(async () => ({ ok: false, status: 503 }));
    show();
    expect([chip(), count()]).toEqual([label, '2']);
  });

  it.each([[false, 2], [true, 1]])('hidden from viewers %s: %s filters', async (hidden, filters) => {
    await answer(hidden);
    show();
    expect([chip(), count()]).toEqual([hidden ? null : label, String(filters)]);
  });

  it('one that is in no list is called a category, never by its raw value', async () => {
    await answer(false);
    show('q=x&category=made_up');
    expect(chip()).toBe((locale === 'ar' ? ar : en).search.category);
  });
});
