'use client';

/**
 * Tabs, filters and pages a component keeps in the page's URL, so a reload, a shared link, the browser's Back and
 * every link back (lib/list/return-trail.ts) show what was on screen. For a whole list page use `useListParams`;
 * this is for one part of a page: it leaves every other parameter and the anchor as they are.
 *
 * `spec` says which values are valid (lib/list/params.ts); keep it outside the component.
 */
import { useCallback, useMemo } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { hrefWithParams } from '@/lib/list/page-size';
import { checkValue, parseListParams, replaceListUrl, type ListChanges, type ListSpec, type ListValues } from '@/lib/list/params';

export function useUrlState(spec: ListSpec): [ListValues, (changes: ListChanges) => void] {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const values = useMemo(() => parseListParams(spec, new URLSearchParams(search)), [spec, search]);
  const set = useCallback(
    (changes: ListChanges) => {
      const checked = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, checkValue(spec[key] ?? [], value)]));
      replaceListUrl(window.history, `${hrefWithParams(pathname, window.location.search, checked)}${window.location.hash}`);
    },
    [pathname, spec],
  );
  return [values, set];
}
