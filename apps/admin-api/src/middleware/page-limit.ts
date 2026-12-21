/**
 * Page sizes of every admin list (owner 2026-12-20: admin tables show 10, 25, 50 or 100 rows).
 *
 * A list read takes `limit` (or `pageSize`) from 1 to 100. Anything else (0, a fraction, text,
 * 101 and up) is answered 400 `invalid_request` naming the parameter, never clamped: a caller that
 * asks for 500 rows and silently gets 100 would think it has the whole list. One check here for
 * every GET under /api, so no endpoint can drift; the endpoints still default their own size when
 * none is given and accept every size up to PAGE_LIMIT_MAX.
 */
import type { MiddlewareHandler } from 'hono';
import { apiError } from '../lib/api-error';

export const PAGE_LIMIT_MAX = 100;
export const PAGE_LIMIT_PARAMS = ['limit', 'pageSize'] as const;

export interface PageLimitProblem {
  param: (typeof PAGE_LIMIT_PARAMS)[number];
  value: string;
}

/** The first page-size parameter of the query that is not an integer from 1 to 100, or null. */
export function pageLimitProblem(search: URLSearchParams): PageLimitProblem | null {
  for (const param of PAGE_LIMIT_PARAMS) {
    for (const value of search.getAll(param)) {
      if (!/^\d+$/.test(value.trim())) return { param, value };
      const n = Number(value);
      if (n < 1 || n > PAGE_LIMIT_MAX) return { param, value };
    }
  }
  return null;
}

/**
 * The size an endpoint reads: the caller's (already checked by pageLimitMiddleware) or its
 * default. Never clamps to less than PAGE_LIMIT_MAX, so 51–100 are honoured everywhere.
 */
export function pageLimit(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= PAGE_LIMIT_MAX ? n : fallback;
}

export const pageLimitMiddleware: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
  const problem = pageLimitProblem(new URL(c.req.url).searchParams);
  if (!problem) return next();
  return apiError(c, 400, 'invalid_request', { error: `${problem.param} must be a whole number from 1 to ${PAGE_LIMIT_MAX}`, field: problem.param, max: PAGE_LIMIT_MAX });
};
