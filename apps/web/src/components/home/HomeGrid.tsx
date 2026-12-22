'use client';

/** The home page's video grid pieces, shared by the full list and a category's list. */
import { useLanguage } from '@/hooks/useLanguage';

export const HOME_GRID = 'grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-3 xl:grid-cols-3 2xl:grid-cols-5 gap-4';

/** How many cards from the top load at once (the first rows); the rest load as they near the screen */
const EAGER_CARDS = 3;

/** The first card is the largest image only when there is no hero (the hero's image is then the LCP element) */
export function cardLoading(index: number, hasHero: boolean): 'high' | 'eager' | undefined {
  if (index >= EAGER_CARDS) return undefined;
  return index === 0 && !hasHero ? 'high' : 'eager';
}

/**
 * Card-sized placeholders reserve the grid's space so the cards (and the button below) don't shift the
 * layout when they load
 */
export function HomeGridPlaceholder() {
  const { t } = useLanguage();
  return (
    <div role="status" aria-busy="true" data-testid="video-grid-loading" className={HOME_GRID}>
      <span className="sr-only">{t.common.loading}</span>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} aria-hidden="true" className="flex flex-col rounded-lg shadow-md overflow-hidden bg-[var(--fanous-color-surface-raised)]">
          <div className="w-full h-48 bg-[var(--fanous-color-divider)] animate-pulse" />
          <div className="p-4 space-y-2">
            <div className="h-5 w-3/4 rounded bg-[var(--fanous-color-divider)] animate-pulse" />
            <div className="h-4 w-1/2 rounded bg-[var(--fanous-color-divider)] animate-pulse" />
            <div className="h-4 w-1/3 rounded bg-[var(--fanous-color-divider)] animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function HomeLoadMore({ onClick, loading, disabled }: { onClick: () => void; loading: boolean; disabled: boolean }) {
  const { t } = useLanguage();
  return (
    <div className="flex justify-center items-center mt-6" data-testid="home-load-more">
      <button
        onClick={onClick}
        disabled={disabled}
        className="px-4 py-2 bg-[var(--fanous-color-primary)] text-[var(--fanous-color-on-primary)] rounded aun-disabled-primary"
      >
        {loading ? t.common.loading : t.common.loadMore}
      </button>
    </div>
  );
}
