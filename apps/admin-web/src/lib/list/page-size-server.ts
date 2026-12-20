/**
 * The size a table opens on, on the server (lib/list/page-size.ts has the rule): the URL's
 * `?pageSize=`, else the size this admin last chose for the table on this device, else 10.
 * Server-only: it reads the request's cookies and the admin session.
 */
import { cookies } from 'next/headers';
import { getAdminSession } from '@/lib/auth';
import { PAGE_SIZE_COOKIE, PAGE_SIZE_PARAM, decodeRemembered, resolvePageSize, type PageSize } from './page-size';

type Search = Record<string, string | string[] | undefined> | URLSearchParams;

/** `param`: the URL key of this table's size when its page has two pagers (default "pageSize"). */
export async function tablePageSize(table: string, search: Search, param: string = PAGE_SIZE_PARAM): Promise<PageSize> {
  const raw = search instanceof URLSearchParams ? search.get(param) ?? undefined : search[param];
  const [store, session] = await Promise.all([cookies(), getAdminSession()]);
  return resolvePageSize(raw, decodeRemembered(store.get(PAGE_SIZE_COOKIE)?.value), session?.user.id, table);
}
