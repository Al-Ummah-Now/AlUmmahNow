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
import { AD_LANGUAGES, type AdLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { useAd, type PageAd } from '@/hooks/useAd';
import { useSteady } from '@/hooks/useSteady';
import { MAIN_CONTENT_ID } from '@/components/SkipLinks';
import { AdCard, AdCardPlace } from './AdCard';

const adLanguage = (lang: string): AdLanguage => (AD_LANGUAGES as readonly string[]).includes(lang) ? (lang as AdLanguage) : 'en';

function useHide(page: PageAd) {
  return () => {
    page.hide();
    // The card leaves with the button that had the focus
    document.getElementById(MAIN_CONTENT_ID)?.focus({ preventScroll: true });
  };
}

export function HomeAd() {
  const lang = adLanguage(useLanguage().lang);
  const page = useAd('home', lang);
  const hide = useHide(page);
  const { slot, shown, space } = useSteady(page.ad, { present: page.ad !== null, free: page.status === 'hidden' });
  return (
    <div ref={slot} style={{ minHeight: space }} hidden={!shown && !space} data-testid="home-ad">
      {shown && <AdCard ad={shown} lang={lang} onHide={hide} />}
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
  const present = page.status === 'asking' || page.status === 'shown';
  const { slot, space, waits } = useSteady(page.ad, { present, free: early || page.status === 'hidden', scope: videoId });
  const drawn = present && !waits;
  return (
    <div ref={slot} className={side ? 'mb-4' : 'mt-4 px-4'} style={{ minHeight: space }} hidden={!drawn && !space} data-testid="watch-ad">
      {drawn && (page.ad ? <AdCard ad={page.ad} lang={lang} side={side} watch onHide={hide} /> : <AdCardPlace side={side} />)}
    </div>
  );
}
