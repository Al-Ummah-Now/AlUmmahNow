'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { adsErrorText, type AdsResult } from '@/lib/ads/model';
import { logger } from '@/lib/logger-client';
import { sessionEnded } from '@/lib/session-ended';

/** Runs a change of the Ads pages: what it answered, and a refusal in words (ads.errors). `atFields`: the form shows what is wrong beside each field itself. */
export function useAdsAction({ atFields = false }: { atFields?: boolean } = {}) {
  const { t } = useLanguage();
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function run<T>(name: string, action: () => Promise<AdsResult<T>>, opts: { success?: string; refresh?: boolean } = {}): Promise<AdsResult<T>> {
    setBusy(name);
    setError(null);
    setMessage(null);
    let result: AdsResult<T>;
    try {
      result = await action();
    } catch (e) {
      const ended = await sessionEnded();
      if (!ended) logger.error('[ads] Request failed', { name, error: e instanceof Error ? e.message : String(e) });
      result = { ok: false, status: ended ? 401 : 0, error: 'request failed' };
    }
    setBusy(null);
    if (result.ok) {
      if (opts.success) setMessage(opts.success);
      if (opts.refresh !== false) router.refresh();
    } else {
      logger.warn('[ads] Change refused', { name, status: result.status, code: result.code });
      setError(adsErrorText(result, t, !atFields));
    }
    return result;
  }

  return { run, busy, error, message, setError };
}
