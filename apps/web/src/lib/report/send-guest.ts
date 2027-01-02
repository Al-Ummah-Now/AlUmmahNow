/** Sends a report that keeps nothing about the person (POST /api/report), with the human check when the server asks for it. */
import type { HumanCheckResult } from '@/hooks/useHumanCheck';
import { logger } from '@/lib/logger-client';

export type GuestSendError = 'rate_limited' | 'human_check' | 'unavailable' | 'network' | 'failed';

/** Ads can be reported only while they are on. Without an answer: no. */
export async function adsCanBeReported(): Promise<boolean> {
  try {
    const res = await fetch('/api/report', { credentials: 'same-origin', cache: 'no-store' });
    return res.ok && ((await res.json()) as { ads?: unknown }).ads === true;
  } catch (error) {
    logger.warn('[report] Could not read whether ads can be reported', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Null when it was sent. */
export async function sendGuestReport(
  report: Record<string, string>,
  ensureHuman: (kind: 'report', siteKey: string) => Promise<HumanCheckResult>,
): Promise<GuestSendError | null> {
  const send = (turnstileToken?: string) =>
    fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ ...(turnstileToken ? { turnstileToken } : {}), ...report }),
    });
  try {
    let res = await send();
    if (res.status === 403) {
      const asked = (await res.clone().json().catch(() => ({}))) as { error?: string; siteKey?: string };
      if (asked.error === 'human_check_required' && asked.siteKey) {
        const human = await ensureHuman('report', asked.siteKey);
        if (!human.ok) return 'human_check';
        res = await send(human.token);
        if (res.status === 403) return 'human_check';
      }
    }
    if (res.status === 201) return null;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    logger.warn('[report] Report not accepted', { status: res.status, error: body.error });
    return res.status === 429 ? 'rate_limited' : res.status === 503 || body.error === 'feature_off' ? 'unavailable' : 'failed';
  } catch (error) {
    logger.warn('[report] Network error', { error: error instanceof Error ? error.message : String(error) });
    return 'network';
  }
}
