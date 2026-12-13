/**
 * Why a job failed or waits, as a code. A source's error text can hold addresses, file names or provider
 * bodies, so it never reaches the projection: a text that already is a code stays, anything else is sorted
 * into one of these. The full text stays on the source's own page and the Errors page.
 */
export const JOB_REASONS = ['timeout', 'rate_limited', 'refused', 'not_found', 'unavailable', 'resource_limit', 'budget', 'storage', 'stalled', 'invalid_input', 'cancelled', 'gave_up', 'unknown'] as const;
export type JobReason = (typeof JOB_REASONS)[number];

const CODE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;
const RULES: readonly (readonly [RegExp, JobReason])[] = [
  [/cancel/, 'cancelled'],
  [/time[d]?[ -]?out|deadline|took too long/, 'timeout'],
  [/\b429\b|rate.?limit|too many requests|throttl/, 'rate_limited'],
  [/\b40[13]\b|unauthori[sz]ed|forbidden|permission|access denied|refused the/, 'refused'],
  [/budget|quota|allowance|spend(ing)? (cap|limit)/, 'budget'],
  [/out of memory|memory limit|cpu limit|exceeded .*limit|too large/, 'resource_limit'],
  [/\b404\b|not.?found|no longer exists|is gone|missing/, 'not_found'],
  [/d1_error|sqlite|database|storage/, 'storage'],
  [/stall|stuck|no progress|heartbeat/, 'stalled'],
  [/\b5\d\d\b|unavailable|network|fetch failed|econn|socket|connection|overloaded/, 'unavailable'],
  [/invalid|unsupported|malformed|could not (parse|decode)|corrupt/, 'invalid_input'],
];

export function jobReason(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  // A code has a separator or is one we know: a lone word could be anybody's name
  if (t.length <= 64 && CODE.test(t) && (/[_-]/.test(t) || (JOB_REASONS as readonly string[]).includes(t))) return t.replace(/-/g, '_');
  const low = t.toLowerCase();
  return RULES.find(([re]) => re.test(low))?.[1] ?? 'unknown';
}
