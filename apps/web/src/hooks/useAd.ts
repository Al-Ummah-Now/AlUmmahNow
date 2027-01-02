'use client';

/**
 * The one ad of a page opening (wiki AUN-ADS §5, docs/features/ads.md). It asks only when this person gets ads
 * (`features.ads`: false for paying members), the website is not inside one of our apps, the page may have one, and the
 * page itself has loaded. The ad is picked here, by weight, and stays until the page is left. Until it was drawn it may
 * wait for long (useSteady), so its dates and its age are looked at again in the moment it is drawn (`useDrawableAd`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ADS_FRESH_MS, pickAd, type AdCountEvent, type AdItem, type AdLanguage, type AdSurface } from '@al-ummah/shared-types';
import { useFeatures } from '@/hooks/useFeatures';
import { sendAdCount } from '@/lib/ads/count';
import { ADS_TIMEOUT_MS, fetchAds } from '@/lib/ads/fetch';
import { hideAd, readHiddenAds } from '@/lib/ads/hidden';
import { isInsideApp } from '@/lib/ads/inside-app';
import { logger } from '@/lib/logger-client';
import type { AdCard } from '@/components/ads/AdCard';

/** The card comes with its ad: who gets none doesn't load it */
type Card = typeof AdCard;

export interface PageAd {
  /** `off`: this page has none. `asking`: one may come. `none`: it was asked for and there is none. `hidden`: the person hid it. */
  status: 'off' | 'asking' | 'none' | 'shown' | 'hidden';
  ad: AdItem | null;
  Card: Card | null;
  /** When it was asked for (epoch ms) */
  askedAt: number;
  /** It is on the page, or was: it stays, also when it ends meanwhile */
  drawn: boolean;
  hide: () => void;
  /** The card was seen, or its link pressed: each is sent once for this opening, however often the card is drawn */
  count: (event: AdCountEvent) => void;
  /** Forget the answer and ask again */
  again: () => void;
  noteDrawn: () => void;
}

interface Answer {
  opening: string;
  ad: AdItem | null;
  Card?: Card;
  askedAt?: number;
  drawn?: boolean;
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

/** May an ad that was not drawn yet still be drawn? Not before or after its dates, nor from an answer older than 5 minutes. */
const isCurrent = (ad: AdItem, askedAt: number): boolean => {
  const now = Date.now();
  return now >= askedAt && now - askedAt < ADS_FRESH_MS && Date.parse(ad.startsAt) <= now && now < Date.parse(ad.endsAt);
};

/** The page's ad as it may be drawn now. For the component that draws it: each time it draws, the clock is read. */
export function useDrawableAd({ status, ad, askedAt, drawn, again }: PageAd): { status: PageAd['status']; ad: AdItem | null } {
  const late = ad !== null && !drawn && !isCurrent(ad, askedAt);
  useEffect(() => {
    if (late) again();
  }, [late, again]);
  return late ? { status: 'asking', ad: null } : { status, ad };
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
      const askedAt = Date.now();
      void fetchAds(surface, lang, request.signal).then(async (ads) => {
        clearTimeout(timer);
        if (left) return;
        const picked = pickAd(ads, { hidden: new Set(readHiddenAds()), now: Date.now() });
        const card = picked && (await import('@/components/ads/AdCard').catch((error: unknown) => {
          logger.warn('[ads] The card did not load', { error });
          return null;
        }));
        if (!left) setAnswer(card ? { opening, ad: picked, Card: card.AdCard, askedAt } : { opening, ad: null });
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

  const again = useCallback(() => setAnswer(null), []);
  const noteDrawn = useCallback(() => setAnswer((now) => (now?.ad && !now.drawn ? { ...now, drawn: true } : now)), []);

  // Turned off: what was drawn is gone, and may come back only while it is current
  useEffect(() => {
    if (!on) setAnswer((now) => (now?.drawn ? { ...now, drawn: false } : now));
  }, [on]);

  // One opening has one answer, whatever is noted in it later
  const askedAt = answer?.askedAt ?? 0;
  // What was sent, by the opening and not the answer: after a while the same opening asks again
  const sent = useRef(new Set<AdCountEvent>());
  useEffect(() => {
    sent.current = new Set();
  }, [opening]);
  const count = useCallback((event: AdCountEvent) => {
    if (!id || sent.current.has(event)) return;
    sent.current.add(event);
    sendAdCount({ creative: id, surface, platform: 'web', language: lang, event });
  }, [id, surface, lang]);

  const status = !on ? 'off' : !answered ? 'asking' : ad ? 'shown' : answer.hidden ? 'hidden' : 'none';
  return { status, ad, Card: (ad && answer?.Card) || null, askedAt, drawn: answer?.drawn === true, hide, count, again, noteDrawn };
}
