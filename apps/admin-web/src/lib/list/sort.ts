/** The address of a list in another order: its tab, filters and page size stay, and it starts at the first page. */
import { hrefWithParams } from './page-size';

export function sortHref(pathname: string, search: string | URLSearchParams, sort: string, standard: string): string {
  return hrefWithParams(pathname, search, { sort: sort === standard ? undefined : sort, page: undefined, cursor: undefined });
}
