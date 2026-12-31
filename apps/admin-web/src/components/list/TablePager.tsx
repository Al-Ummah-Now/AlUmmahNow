'use client';

/**
 * Every admin table's pager (owner 2026-12-20): "1–10 of 245", Previous / Page 1 of 25 / Next and
 * "Rows per page" (10, 25, 50, 100; 10 by default). Rules and links: lib/list/page-size.ts.
 *
 * It works from the current URL, so a server page only says where the list is (`position`) and
 * how big its pages are: Previous and Next are links that keep every filter, and a new size
 * navigates to the page that holds the first row on screen (a cursor list keeps its cursor).
 * The size is also remembered for this admin on this device (POST /api/list/page-size), so the
 * table opens on it next time. A list that keeps its state in the browser (Videos, the payments
 * and jobs panels) passes `onNavigate` and applies the changes itself.
 *
 * Numbers in the locale's digits, never grouped in Arabic (numberFormat). On a phone the parts
 * wrap onto their own lines; nothing scrolls sideways.
 */
import { useCallback, useId } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { ListLink } from './ListLink';
import { useListMove } from './useListMove';
import { Select } from '@/components/select/Select';
import { fieldClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { numberFormat } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger-client';
import { PAGE_SIZES, PAGE_SIZE_PARAM, hrefWithParams, moveChanges, pagerModel, pagerVisible, parsePageSize, resizeChanges, type PageSize, type PagerPosition } from '@/lib/list/page-size';

export type PagerChanges = Record<string, string | undefined>;

export interface TablePagerProps {
  /** The table's id for the remembered size ("users", "errors.causes"); lib/list/page-size isTableId. */
  table: string;
  position: PagerPosition;
  pageSize: number;
  /** Rows on this page. */
  shown: number;
  /** A list that keeps its state itself: gets the query changes instead of a navigation. */
  onNavigate?: (changes: PagerChanges) => void;
  /** The rows on screen are the previous page while the next one loads. */
  busy?: boolean;
  testId?: string;
}

const pagerButton =
  'inline-flex items-center px-3 py-2 bg-surface border border-border text-fg rounded hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary disabled:cursor-not-allowed';

/** Tells the server which size this admin chose for the table (a failure only means it is not remembered). */
export function rememberPageSize(table: string, pageSize: number): void {
  try {
    void fetch('/api/list/page-size', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ table, pageSize }), keepalive: true }).catch((error: unknown) => {
      logger.debug('[pager] Page size not remembered', { table, error: error instanceof Error ? error.message : String(error) });
    });
  } catch (error) {
    logger.debug('[pager] Page size not remembered', { table, error: error instanceof Error ? error.message : String(error) });
  }
}

export function TablePager({ table, position, pageSize, shown, onNavigate, busy = false, testId = 'table-pager' }: TablePagerProps) {
  const { t, locale } = useLanguage();
  const pathname = usePathname();
  const search = useSearchParams();
  const { move: moveTo } = useListMove();
  const n = (value: number) => numberFormat(locale).format(value);

  const hrefFor = useCallback((changes: PagerChanges) => hrefWithParams(pathname, search?.toString() ?? '', changes), [pathname, search]);
  const go = useCallback(
    (changes: PagerChanges) => {
      const size = parsePageSize(changes[position.sizeParam ?? PAGE_SIZE_PARAM]);
      if (size) rememberPageSize(table, size);
      if (onNavigate) onNavigate(changes);
      else moveTo(hrefFor(changes), Object.keys(changes), false);
    },
    [hrefFor, onNavigate, moveTo, position.sizeParam, table],
  );

  if (!pagerVisible(position, pageSize, shown)) return null;
  const model = pagerModel(position, pageSize, shown);

  const move = (to: 'first' | 'previous' | 'next', label: string, testIdPart: string, rel?: 'prev' | 'next') => {
    const changes = moveChanges(position, pageSize, to);
    return onNavigate ? (
      <button type="button" className={pagerButton} onClick={() => go(changes)} data-testid={`${testId}-${testIdPart}`}>
        {label}
      </button>
    ) : (
      <ListLink own={Object.keys(changes)} href={hrefFor(changes)} className={pagerButton} rel={rel} scroll={false} data-testid={`${testId}-${testIdPart}`}>
        {label}
      </ListLink>
    );
  };

  return (
    <nav
      aria-label={t('list.pager.label')}
      className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 text-sm"
      aria-busy={busy || undefined}
      data-testid={testId}
      data-table={table}
      data-page-size={pageSize}
    >
      <span className="text-fg-muted tabular-nums" aria-live="polite" data-testid={`${testId}-range`}>
        {model.range
          ? model.range.from === 0
            ? t('list.pager.none')
            : model.total !== null
              ? t('list.pager.range', { from: n(model.range.from), to: n(model.range.to), total: n(model.total) })
              : t('list.pager.rangeOpen', { from: n(model.range.from), to: n(model.range.to) })
          : shown > 0
            ? t('list.pager.shown', { count: n(shown) })
            : null}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        {model.first && move('first', t('list.pager.first'), 'first')}
        {model.hasPrevious && !model.first && move('previous', t('list.pager.previous'), 'prev', 'prev')}
        {model.page !== null && model.pages !== null && model.pages > 1 && (
          <span className="px-2 text-fg-muted tabular-nums" aria-current="page" data-testid="page-indicator">
            {t('list.pager.pageOf', { page: n(model.page), pages: n(model.pages) })}
          </span>
        )}
        {model.hasNext && move('next', t('list.pager.next'), 'next', 'next')}
      </span>
      <PageSizeControl table={table} pageSize={pageSize} onChange={(size) => go(resizeChanges(position, pageSize, size))} testId={`${testId}-size`} remember={false} />
    </nav>
  );
}

/**
 * "Rows per page" alone, for a live feed that loads more as it goes (the jobs dashboard, duplicates):
 * the same control and the same remembered size as TablePager, setting how many rows each read takes.
 */
export function PageSizeControl({ table, pageSize, onChange, testId = 'page-size', remember = true }: { table: string; pageSize: number; onChange: (size: PageSize) => void; testId?: string; remember?: boolean }) {
  const { t, locale } = useLanguage();
  const labelId = useId();
  const n = (value: number) => numberFormat(locale).format(value);
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span id={labelId} className="text-fg-muted whitespace-nowrap">
        {t('list.pager.rowsPerPage')}
      </span>
      <Select
        value={String(pageSize)}
        onChange={(e) => {
          const size = parsePageSize(e.target.value);
          if (!size || size === pageSize) return;
          // TablePager remembers it itself before it navigates
          if (remember) rememberPageSize(table, size);
          onChange(size);
        }}
        aria-labelledby={labelId}
        className={`${fieldClass} !py-1.5 gap-2 min-w-[4.5rem]`}
        data-testid={testId}
      >
        {PAGE_SIZES.map((size) => (
          <option key={size} value={String(size)}>
            {n(size)}
          </option>
        ))}
      </Select>
    </span>
  );
}
