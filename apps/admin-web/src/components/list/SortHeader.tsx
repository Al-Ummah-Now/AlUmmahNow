/**
 * Sorting by a column (server-side, so over the whole list). From md the column's name is a link that sorts by it,
 * and a second press turns the order round; `aria-sort` on the header says how the list is sorted. Below md the
 * tables stack and show no header, so SortMenu takes its place. No hooks: server and client pages both use it.
 */
import Link from '@/components/AppLink';
import type { Translator } from '@/i18n/translate';

export interface SortColumn {
  /** The orders of this column: values going up (A to Z, oldest to newest) and down */
  asc: string;
  desc: string;
  /** The one a first press gives */
  first: 'asc' | 'desc';
}

export function SortHeader({ label, column, current, hrefFor, orderName, t, className = '', testId }: {
  label: string;
  column: SortColumn;
  /** The list's sort now */
  current: string;
  hrefFor: (sort: string) => string;
  /** A sort in words ("Newest first") */
  orderName: (sort: string) => string;
  t: Translator;
  className?: string;
  testId: string;
}) {
  const now = current === column.asc ? 'ascending' : current === column.desc ? 'descending' : 'none';
  const next = now === 'none' ? column[column.first] : now === 'ascending' ? column.desc : column.asc;
  return (
    <th role="columnheader" scope="col" aria-sort={now} className={`text-start px-3 py-3 text-sm font-medium text-fg-muted ${className}`} data-testid={testId}>
      <span className="md:hidden">{label}</span>
      <Link
        href={hrefFor(next)}
        scroll={false}
        aria-label={t('list.sort.header', { column: label, order: orderName(next) })}
        className={`hidden items-center gap-1 rounded hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus md:inline-flex ${now === 'none' ? '' : 'text-fg'}`}
      >
        <span>{label}</span>
        <svg aria-hidden="true" data-help-exempt="the arrow of a named sort link" viewBox="0 0 10 14" width="8" height="12" className="shrink-0" fill="currentColor">
          <path d="M5 1 9 6H1Z" opacity={now === 'descending' ? 0.3 : now === 'ascending' ? 1 : 0.45} />
          <path d="M5 13 1 8h8Z" opacity={now === 'ascending' ? 0.3 : now === 'descending' ? 1 : 0.45} />
        </svg>
      </Link>
    </th>
  );
}
