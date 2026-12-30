'use client';

/**
 * Search v2 page body (Story 29.8), shared by the LTR and RTL page variants.
 * All spacing uses logical properties (ps/pe/ms/me/start/end) so the same
 * markup mirrors correctly under dir="rtl".
 */

import dynamic from 'next/dynamic';
import { activeFilterKeys } from '@/lib/search/url-state';
import { fillTemplate } from '@al-ummah/shared-types';
import React, { useState } from 'react';
import { AlertCircle, Search as SearchIcon } from 'lucide-react';
import type { SearchPageModel } from '@/hooks/useSearchPage';
import { useOnAir } from '@/hooks/useOnAir';
import { useBriefWait } from '@/hooks/useBriefWait';
import { cn } from '@/lib/utils';
import { useSteadyStreams } from '@/hooks/useSteadyStreams';
import { LiveSlot } from '@/components/live/LiveSlot';
import { LiveNowRow } from '@/components/live/LiveNowRow';
import { useLanguage } from '@/hooks/useLanguage';
import { SearchBar } from './SearchBar';
import { ActiveFilterChips, SearchFilterButton, SearchFilterPanel, SearchTypeChips } from './SearchFilterPanel';
import { SearchResultList, SearchResultSkeleton } from './SearchResultList';
import { SearchTranscriptMatches } from './SearchTranscriptMatches';

// `loading` gives it a boundary of its own: without one the whole page goes blank, and loses the focus, until it is in
const EmptySearchSuggestions = dynamic(() => import('./EmptySearchSuggestions'), { loading: () => null });

interface EmptySearchProps {
  model: SearchPageModel;
  /** What a stream that started since says instead: it is at the end of the page, and nothing here may move */
  foundSince: string | null;
}

function EmptySearch({ model, foundSince }: EmptySearchProps) {
  const { t } = useLanguage();
  const { state } = model;
  const filtered = state.type || state.sort !== 'relevance' || activeFilterKeys(state).length > 0;
  const [before, after] = t.search.noResultsMessage.split('{query}');
  return (
    <>
      <div className="min-w-0 py-4 text-center" data-testid={foundSince ? 'search-found-since' : 'search-empty'}>
        <h2 className="mb-2 text-lg font-semibold text-gray-700 dark:text-gray-200">{foundSince ?? t.search.noResultsTitle}</h2>
        <p className={cn('text-balance text-sm text-gray-500 dark:text-gray-400', foundSince && 'invisible')}>
          {state.q ? <>{before}<bdi dir="auto" className="inline-block max-w-[50%] truncate align-bottom">{state.q}</bdi>{after}</> : t.search.noFilteredResults}
        </p>
        {filtered && (
          <button type="button" onClick={model.clearFilters} className="mt-4 h-10 rounded-full bg-gray-700 px-5 text-white hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
            {t.search.clearFilters}
          </button>
        )}
      </div>
      <EmptySearchSuggestions />
    </>
  );
}

export function SearchPageBody({ model }: { model: SearchPageModel }) {
  const { t, lang } = useLanguage();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { state, results, transcripts } = model;

  // Streams on air say it too: no filter of the panel fits one (none has a length, a date or a category to go by)
  const liveSearched = !!state.q && (!state.type || state.type === 'video') && activeFilterKeys(state).every((key) => key === 'channelId');
  const live = useOnAir({ q: state.q, channelId: state.channelId }, { enabled: liveSearched });

  // The live row and the results come together: a row that came later would have to wait until it is out of view
  const awaitsLive = useBriefWait(model.status === 'done' && live.pending);
  const status = awaitsLive ? 'loading' : model.status;

  const row = useSteadyStreams(live.streams, { free: status !== 'done', scope: `${state.q}|${state.channelId ?? ''}` });

  const empty = status === 'done' && results.length === 0 && transcripts.length === 0 && row.shown.length === 0 && !live.pending;
  const resultCount = results.length + live.streams.length || transcripts.length;
  const announcement = resultCount === 1 ? t.search.foundOneResult : fillTemplate(lang, t.search.foundResults, { count: resultCount });
  const foundSince = row.late.length > 0 ? announcement : null;

  return (
    <main className="flex w-full flex-col gap-4 p-4 md:p-6" data-testid="search-page">
      <h1 className="text-2xl font-bold text-gray-900 dark:text-white sm:hidden">{t.search.searchPageTitle}</h1>

      {/* The header has this box from sm up */}
      <div className="sm:hidden">
      <SearchBar
        value={model.draft}
        onChange={model.setDraft}
        onSubmit={model.submit}
        onSelectCategory={category => model.update({ category, type: state.type ?? 'video' })}
        history={model.history}
        onRemoveHistory={model.removeHistoryEntry}
        onClearHistory={model.clearHistory}
        autoFocus={!state.q}
        channelId={state.channelId}
      />
      </div>

      <div className="flex items-center gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <SearchTypeChips state={state} onChange={type => model.update({ type })} />
        </div>
        <SearchFilterButton state={state} open={filtersOpen} onOpenChange={setFiltersOpen} />
      </div>

      <SearchFilterPanel
        state={state}
        open={filtersOpen}
        onOpenChange={setFiltersOpen}
        onChange={model.update}
        onClear={() => {
          model.clearFilters();
          setFiltersOpen(false);
        }}
      />

      <ActiveFilterChips state={state} channelName={model.channelName} onRemove={model.removeFilter} />

      <div aria-live="polite" className="sr-only">
        {status === 'loading' ? t.search.searching : empty && !foundSince ? t.search.noResultsTitle : status === 'done' ? announcement : ''}
      </div>

      {status === 'idle' && (
        <div className="flex flex-col items-center gap-3 py-16 text-center text-gray-500 dark:text-gray-400" data-testid="search-idle">
          <SearchIcon className="h-10 w-10" aria-hidden="true" />
          <p className="max-w-md">{t.search.startSearching}</p>
        </div>
      )}

      {status === 'loading' && <SearchResultSkeleton />}

      {status === 'error' && (
        <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center" data-testid="search-error">
          <AlertCircle className="h-8 w-8 text-red-500" aria-hidden="true" />
          <p className="text-gray-700 dark:text-gray-200">{t.search.searchError}</p>
          <button type="button" onClick={model.retry} className="h-10 rounded-full bg-gray-800 px-5 text-white hover:bg-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
            {t.search.retry}
          </button>
        </div>
      )}

      {status === 'done' && (
        <>
          {model.relaxed && !empty && (
            <p className="rounded-md bg-brand-soft dark:bg-brand-soft px-3 py-2 text-sm text-brand-ink dark:text-brand-ink" data-testid="search-relaxed">
              {t.search.relaxedNotice}
            </p>
          )}
          <LiveSlot row={row}>
            <LiveNowRow streams={row.shown} testId="search-live-now" />
          </LiveSlot>
          <SearchTranscriptMatches matches={transcripts} query={state.q} />
          {results.length > 0 ? (
            <>
              <SearchResultList results={results} />
              {model.hasMore && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    data-testid="search-load-more"
                    onClick={model.loadMore}
                    disabled={model.loadingMore}
                    className="h-11 rounded-full border border-gray-300 dark:border-gray-600 px-6 text-gray-800 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800 aun-disabled-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    {model.loadingMore ? t.search.loadingMore : t.search.loadMore}
                  </button>
                </div>
              )}
            </>
          ) : empty ? <EmptySearch model={model} foundSince={foundSince} /> : null}
          {row.late.length > 0 && (
            <div ref={row.tail}>
              <LiveNowRow streams={row.late} testId="search-live-now" />
            </div>
          )}
        </>
      )}
    </main>
  );
}
