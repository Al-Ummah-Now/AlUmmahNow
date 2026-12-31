/**
 * Sorting by a column (server-side, so over the whole list). From md the column's name is a link that sorts by it,
 * and a second press turns the order round; `aria-sort` on the header says how the list is sorted. Below md the
 * tables stack and show no header, so SortMenu takes its place. No hooks: server and client pages both use it.
 */
import { ListLink } from './ListLink';
import type { Translator } from '@/i18n/translate';

export interface SortColumn {
  /** The orders of this column: values going up (A to Z, oldest to newest) and down */
  asc: string;
  desc: string;
  /** The one a first press gives */
  first: 'asc' | 'desc';
}

interface SortHead {
  label: string;
  column: SortColumn;
  testId: string;
}
interface SortList {
  /** The list's sort now */
  current: string;
  hrefFor: (sort: string) => string;
  /** A sort in words ("Newest first") */
  orderName: (sort: string) => string;
  t: Translator;
}
const orderOf = (column: SortColumn, current: string) => (current === column.asc ? 'ascending' : current === column.desc ? 'descending' : 'none');
const thClass = 'text-start px-3 py-3 text-sm font-medium text-fg-muted';

function SortLink({ label, column, current, hrefFor, orderName, t }: Omit<SortHead, 'testId'> & SortList) {
  const now = orderOf(column, current);
  const next = now === 'none' ? column[column.first] : now === 'ascending' ? column.desc : column.asc;
  return (
    <>
      <span className="md:hidden">{label}</span>
      <ListLink
        own={['sort']}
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
      </ListLink>
    </>
  );
}

export function SortHeader({ className = '', testId, ...link }: SortHead & SortList & { className?: string }) {
  return (
    <th role="columnheader" scope="col" aria-sort={orderOf(link.column, link.current)} className={`${thClass} ${className}`} data-testid={testId}>
      <SortLink {...link} />
    </th>
  );
}

/** One column that shows several things under each other, each with its own sort. `title`: a first line that sorts nothing. */
export function SortHeaderGroup({ title, heads, className = '', ...list }: SortList & { title?: string; heads: readonly SortHead[]; className?: string }) {
  const sorted = heads.map((h) => orderOf(h.column, list.current)).find((o) => o !== 'none') ?? 'none';
  return (
    <th role="columnheader" scope="col" aria-sort={sorted} className={`${thClass} align-top ${className}`}>
      {title && <span className="block">{title}</span>}
      {heads.map(({ testId, ...head }) => <span key={testId} className="block" data-testid={testId}><SortLink {...head} {...list} /></span>)}
    </th>
  );
}
