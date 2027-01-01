'use client';

/**
 * The one ad of a page opening (wiki AUN-ADS §5, docs/features/ads.md). It asks only when this person gets ads
 * (`features.ads`: false for paying members), the website is not inside one of our apps, the page may have one, and the
 * page itself has loaded. The ad is picked here, by weight, and stays until the page is left.
 */
import { useCallback, useEffect, useState } from 'react';
import { pickAd, type AdItem, type AdLanguage, type AdSurface } from '@al-ummah/shared-types';
import { useFeatures } from '@/hooks/useFeatures';
import { ADS_TIMEOUT_MS, fetchAds } from '@/lib/ads/fetch';
import { hideAd, readHiddenAds } from '@/lib/ads/hidden';
import { isInsideApp } from '@/lib/ads/inside-app';

export interface PageAd {
  /** `off`: this page has none. `asking`: one may come. `none`: it was asked for and there is none. `hidden`: the person hid it. */
  status: 'off' | 'asking' | 'none' | 'shown' | 'hidden';
  ad: AdItem | null;
  hide: () => void;
}

interface Answer {
  opening: string;
  ad: AdItem | null;
  hidden?: boolean;
}

/** Calls `run` once the page has loaded and the browser has nothing better to do. Returns the undo. */
export function afterThePage(run: () => void): () => void {
  let idle: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(run, { timeout: 2000 });
    else timer = setTimeout(run, 200);
  };
  if (document.readyState === 'complete') wait();
  else window.addEventListener('load', wait, { once: true });
  return () => {
    window.removeEventListener('load', wait);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    clearTimeout(timer);
  };
}

/** `page`: what is open there (the video's id), so another one is another opening. `allowed`: may it have an ad at all? */
export function useAd(surface: AdSurface, lang: AdLanguage, { page = '', allowed = true }: { page?: string; allowed?: boolean } = {}): PageAd {
  const { ready, features } = useFeatures();
  const on = allowed && ready && features.ads === true && !isInsideApp();
  const opening = `${surface}:${lang}:${page}`;
  const [answer, setAnswer] = useState<Answer | null>(null);
  const answered = answer?.opening === opening;

  useEffect(() => {
    if (!on || answered) return undefined;
    const request = new AbortController();
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = afterThePage(() => {
      if (!navigator.onLine) {
        setAnswer({ opening, ad: null });
        return;
      }
      timer = setTimeout(() => request.abort(), ADS_TIMEOUT_MS);
      void fetchAds(surface, lang, request.signal).then((ads) => {
        clearTimeout(timer);
        if (!left) setAnswer({ opening, ad: pickAd(ads, { hidden: new Set(readHiddenAds()), now: Date.now() }) });
      });
    });
    return () => {
      left = true;
      cancel();
      clearTimeout(timer);
      request.abort();
    };
  }, [on, answered, opening, surface, lang]);

  const ad = on && answered ? answer.ad : null;
  const id = ad?.id;
  const hide = useCallback(() => {
    if (!id) return;
    hideAd(id);
    setAnswer({ opening, ad: null, hidden: true });
  }, [id, opening]);

  const status = !on ? 'off' : !answered ? 'asking' : ad ? 'shown' : answer.hidden ? 'hidden' : 'none';
  return { status, ad, hide };
}
