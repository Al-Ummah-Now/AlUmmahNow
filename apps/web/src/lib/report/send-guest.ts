/** Sends a report that keeps nothing about the person (POST /api/report), with the human check when the server asks for it. */
import type { HumanCheckResult } from '@/hooks/useHumanCheck';
import { logger } from '@/lib/logger-client';

export type GuestSendError = 'rate_limited' | 'human_check' | 'unavailable' | 'network' | 'failed';

/** How long an answer may take. Then the person is told to try again, and what they wrote is still there. */
export const SEND_TIMEOUT_MS = 15_000;
const ASK_TIMEOUT_MS = 3000;

/** One request and its whole answer, in at most `ms`; `signal` ends it earlier. */
async function ask(init: RequestInit, ms: number, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
  const limit = new AbortController();
  const end = () => limit.abort();
  const timer = setTimeout(end, ms);
  signal?.addEventListener('abort', end, { once: true });
  try {
    if (signal?.aborted) end();
    const res = await fetch('/api/report', { ...init, credentials: 'same-origin', signal: limit.signal });
    const body: unknown = res.status === 201 ? null : await res.json().catch(() => null);
    if (limit.signal.aborted) throw new Error('No answer in time');
    return { status: res.status, body: body && typeof body === 'object' ? (body as Record<string, unknown>) : {} };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
  }
}

/** Ads can be reported only while they are on. Null: nobody can say right now, and the server decides when it is sent. */
export async function adsCanBeReported(): Promise<boolean | null> {
  try {
    const { ads } = (await ask({ cache: 'no-store' }, ASK_TIMEOUT_MS)).body;
    return typeof ads === 'boolean' ? ads : null;
  } catch (error) {
    logger.warn('[report] Could not read whether ads can be reported', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Null when it was sent. `signal`: the form was closed, so nothing more is sent. */
export async function sendGuestReport(
  report: Record<string, string>,
  ensureHuman: (kind: 'report', siteKey: string) => Promise<HumanCheckResult>,
  signal?: AbortSignal,
): Promise<GuestSendError | null> {
  const send = (turnstileToken?: string) =>
    ask({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(turnstileToken ? { turnstileToken } : {}), ...report }) }, SEND_TIMEOUT_MS, signal);
  try {
    let res = await send();
    if (res.status === 403 && res.body.error === 'human_check_required' && typeof res.body.siteKey === 'string') {
      const human = await ensureHuman('report', res.body.siteKey);
      if (!human.ok) return 'human_check';
      res = await send(human.token);
      if (res.status === 403) return 'human_check';
    }
    if (res.status === 201) return null;
    logger.warn('[report] Report not accepted', { status: res.status, error: res.body.error });
    return res.status === 429 ? 'rate_limited' : res.status === 503 || res.body.error === 'feature_off' ? 'unavailable' : 'failed';
  } catch (error) {
    if (!signal?.aborted) logger.warn('[report] Network error', { error: error instanceof Error ? error.message : String(error) });
    return 'network';
  }
}
