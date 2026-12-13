/**
 * What the browser may call through the jobs pass-through (app/api/jobs/[...path]/route.ts): admin-api's
 * /api/ops/jobs routes (docs/admin/JOBS-DASHBOARD.md, API) and nothing else. `list` stands for the bare path (with a slash at its end it answers 404).
 * admin-api still checks every permission itself.
 */
import type { ProxyMethod } from './content-proxy';

const JOB = '[^/]{1,400}';
const RULES: readonly (readonly [ProxyMethod, RegExp])[] = [
  ['GET', /^(summary|list|actions)$/],
  ['PUT', /^actions$/],
  ['POST', /^retry-failed(\/preview)?$/],
  ['GET', new RegExp(`^retry-failed/${JOB}$`)],
  ['GET', new RegExp(`^job/${JOB}(/(attempts|export|attempts/[0-9]{1,9}/events))?$`)],
  ['POST', new RegExp(`^job/${JOB}/(retry|cancel)$`)],
];

/** The admin-api path for a browser path, or null when it is not one of ours. A job id may hold any character, a slash included. */
export function upstreamJobsPath(method: string, segments: readonly string[], search = ''): string | null {
  if (!segments.length || segments.some((s) => !s || s === '.' || s === '..')) return null;
  const safe = segments.map(encodeURIComponent);
  const path = safe.join('/');
  if (!RULES.some(([m, rule]) => m === method && rule.test(path))) return null;
  const rest = path === 'list' ? '' : `/${safe[0] === 'job' ? safe.slice(1).join('/') : path}`;
  return `/api/ops/jobs${rest}${search && search !== '?' ? search : ''}`;
}
