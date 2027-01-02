'use client';

/**
 * Where an ad can be: on Home after the Shorts row, and on the video page. One per page. An ad never moves what the
 * person is looking at (hooks/useSteady.ts):
 * - Home is on the screen before the ad is asked for, so the row comes only while its place is out of view.
 * - On the video page the place is kept from the moment the video's details arrive, which draws the page anew anyway
 *   (when it is known by then that this person gets ads; else the card waits as on Home, or, in the side column,
 *   comes while the list under it is still loading). When there turns out to be no ad, the space closes once it is out of view.
 * - An ad the person hides goes at once.
 */
import { useEffect, useRef } from 'react';
import { AD_LANGUAGES, type AdLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { useAd, useDrawableAd, type PageAd } from '@/hooks/useAd';
import { useSteady } from '@/hooks/useSteady';
import { MAIN_CONTENT_ID } from '@/components/SkipLinks';
import { focusElementById } from '@/lib/accessibility/focus-manager';
// The card's own styles too: a card that came without them would stand unstyled and move the page
import '@/theme/ads.css';

const adLanguage = (lang: string): AdLanguage => (AD_LANGUAGES as readonly string[]).includes(lang) ? (lang as AdLanguage) : 'en';

function useHide(page: PageAd) {
  const hiddenHere = useRef(false);
  // The card leaves with the button that had the focus. Only once it is gone: its open dialog would take the focus back
  useEffect(() => {
    if (page.status !== 'hidden' || !hiddenHere.current) return;
    hiddenHere.current = false;
    focusElementById(MAIN_CONTENT_ID, 'main', { scroll: false });
  }, [page.status]);
  return () => {
    hiddenHere.current = true;
    page.hide();
  };
}

/** Tells the page's ad that it is drawn */
function useNoteDrawn(drawn: boolean, { noteDrawn }: PageAd) {
  useEffect(() => {
    if (drawn) noteDrawn();
  }, [drawn, noteDrawn]);
}

/** The card's place on the video page while the ad is asked for */
function AdPlace({ side }: { side: boolean }) {
  return <div className="ad-card" data-side={side || undefined} data-watch data-empty="true" aria-hidden="true" data-testid="ad-place"><div className="hc-body" /><div className="hc-picture" /></div>;
}

export function HomeAd() {
  const lang = adLanguage(useLanguage().lang);
  const page = useAd('home', lang);
  const hide = useHide(page);
  const { ad } = useDrawableAd(page);
  const { slot, shown, space } = useSteady(ad, { present: ad !== null, free: page.status === 'hidden' });
  const { Card } = page;
  useNoteDrawn(shown !== null, page);
  return (
    <div ref={slot} style={{ minHeight: space }} hidden={!shown && !space} data-testid="home-ad">
      {shown && Card && <Card ad={shown} lang={lang} onHide={hide} onCount={page.count} />}
    </div>
  );
}

/** The video page's ad: held by the page, so moving between its two places (phone, side column) is the same opening */
export function useWatchAd(video: { id: string; adsAllowed?: boolean } | null): PageAd {
  return useAd('watch', adLanguage(useLanguage().lang), { page: video?.id, allowed: video?.adsAllowed === true });
}

/** `early`: what stands under it is still loading, so nothing there can move */
export function WatchAd({ page, videoId, side = false, early = false }: { page: PageAd; videoId: string; side?: boolean; early?: boolean }) {
  const lang = adLanguage(useLanguage().lang);
  const hide = useHide(page);
  const { status, ad } = useDrawableAd(page);
  const present = status === 'asking' || status === 'shown';
  const { slot, space, waits } = useSteady(ad, { present, free: early || page.status === 'hidden', scope: videoId });
  const drawn = present && !waits;
  const { Card } = page;
  useNoteDrawn(drawn && ad !== null, page);
  return (
    <div ref={slot} className={side ? 'mb-4' : 'mt-4 px-4'} style={{ minHeight: space }} hidden={!drawn && !space} data-testid="watch-ad">
      {drawn && (ad && Card ? <Card ad={ad} lang={lang} side={side} watch onHide={hide} onCount={page.count} /> : <AdPlace side={side} />)}
    </div>
  );
}
