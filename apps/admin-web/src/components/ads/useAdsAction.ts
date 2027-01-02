'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { adsErrorText, type AdsResult } from '@/lib/ads/model';
import { logger } from '@/lib/logger-client';
import { sessionEnded } from '@/lib/session-ended';

/** Runs a change of ads, then reads the page again; a refusal is one sentence. */
export function useAdsAction() {
  const { t } = useLanguage();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run<T>(name: string, action: () => Promise<AdsResult<T>>): Promise<AdsResult<T>> {
    setBusy(true);
    setError(null);
    let result: AdsResult<T>;
    try {
      result = await action();
    } catch (e) {
      const ended = await sessionEnded();
      if (!ended) logger.error('[ads] Request failed', { name, error: e instanceof Error ? e.message : String(e) });
      result = { ok: false, status: ended ? 401 : 0, error: 'request failed' };
    }
    setBusy(false);
    if (result.ok) router.refresh();
    else {
      logger.warn('[ads] Change refused', { name, status: result.status, code: result.code });
      setError(adsErrorText(result, t));
    }
    return result;
  }

  return { run, busy, error };
}
