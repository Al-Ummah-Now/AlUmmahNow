'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { adsErrorKey, type AdsResult } from '@/lib/ads/model';
import { logger } from '@/lib/logger-client';

/** Runs a change of the Ads pages: what it answered, and the message of a refusal in words (ads.errors). */
export function useAdsAction() {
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
      logger.error('[ads] Request failed', { name, error: e instanceof Error ? e.message : String(e) });
      result = { ok: false, status: 0, error: 'request failed' };
    }
    setBusy(null);
    if (result.ok) {
      if (opts.success) setMessage(opts.success);
      if (opts.refresh !== false) router.refresh();
    } else {
      logger.warn('[ads] Change refused', { name, status: result.status, code: result.code });
      setError(t(adsErrorKey(result)));
    }
    return result;
  }

  return { run, busy, error, message, setError };
}
