/**
 * The categories for the home page's chips, read on the server so they are in the first HTML (Epic 29.11).
 * One read per request: a Worker request must not wait on another request's fetch, as the browser's shared
 * loadCategories (categories.ts) does. The API keeps the answer at the edge.
 */
import { buildApiUrl } from './api-client';
import { parseCategories, type WebVideoCategory } from './categories';

export async function getHomeCategories(): Promise<WebVideoCategory[] | null> {
  const response = await fetch(buildApiUrl('/api/categories'), { headers: { Accept: 'application/json' } });
  return response.ok ? parseCategories(await response.json()) : null;
}
