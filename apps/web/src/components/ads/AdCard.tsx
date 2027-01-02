'use client';

/**
 * One ad (docs/features/ads.md §The card): the label and whose link it is, then the media. The name is the one link, and
 * reaches over the whole card. `side`: the card of the video page's column.
 *
 * The inner classes are `hc-`: filter lists hide names like `ad-label`, and a card must never stand without its label.
 */
import { useEffect, useRef, useState } from 'react';
import { EllipsisVertical, EyeOff, Flag, Info } from 'lucide-react';
import { fillTemplate, type AdCountEvent, type AdItem, type AdLanguage } from '@al-ummah/shared-types';
import { MenuButton } from '@/components/common/MenuButton';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useShown } from '@/hooks/useShown';
import { aboutAd, adCardText } from '@/lib/ads/text';
import { logger } from '@/lib/logger-client';
import type { AdReportInDialog } from './AdReport';

/** Plays once, without sound, while at least half of it is in view. Who asked for less motion or less data gets the still, and so does a browser that refuses to play. */
function AdVideo({ src, poster }: { src: string; poster: string }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    const { saveData } = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection ?? {};
    if (!element || saveData || window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof IntersectionObserver !== 'function') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries[entries.length - 1]!.intersectionRatio < 0.5) element.pause();
      else if (!element.ended) element.play().catch(() => undefined);
    }, { threshold: 0.5 });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <video ref={video} className="hc-picture" src={src} poster={poster} muted playsInline disablePictureInPicture preload="none" tabIndex={-1} aria-hidden="true" data-testid="ad-video" />;
}

/** `watch`: on the video page, where the card's place is there before it and both have one height (theme/ads.css) */
export function AdCard({ ad, lang, side = false, watch = false, onHide, onCount }: { ad: AdItem; lang: AdLanguage; side?: boolean; watch?: boolean; onHide: () => void; onCount: (event: AdCountEvent) => void }) {
  const t = adCardText(lang);
  const [open, setOpen] = useState<'about' | 'report' | null>(null);
  const card = useRef<HTMLElement>(null);
  useShown(card, () => onCount('shown'));
  /** The form, the human check and their words come when somebody reports an ad */
  const [Report, setReport] = useState<typeof AdReportInDialog | 'failed' | null>(null);
  const sending = useRef(false);
  const close = () => {
    // Its answer would be lost: it stays open until then (at most 15 seconds, lib/report/send-guest.ts)
    if (!sending.current) setOpen(null);
  };
  const report = () => {
    setOpen('report');
    if (typeof Report === 'function') return;
    setReport(null);
    import('./AdReport').then(
      (m) => setReport(() => m.AdReportInDialog),
      (error: unknown) => {
        logger.warn('[ads] The report form did not load', { error: error instanceof Error ? error.message : String(error) });
        setReport('failed');
      },
    );
  };
  return (
    <aside ref={card} className="ad-card" data-side={side || undefined} data-watch={watch || undefined} aria-label={fillTemplate(lang, t.region, { sponsor: ad.sponsor.name })} data-testid="ad-card" data-ad={ad.id}>
      <div className="hc-body">
        <p className="hc-top">
          <span className="hc-label" data-testid="ad-label">{t.label}</span>
          <a className="hc-link" href={ad.link.url} target="_blank" rel="sponsored noopener noreferrer" onClick={() => onCount('opened')} onAuxClick={(e) => e.button === 1 && onCount('opened')} data-testid="ad-link">
            <bdi>{ad.sponsor.name}</bdi> <span className="sr-only">({t.newTab})</span>
          </a>
        </p>
      </div>
      {ad.video ? (
        <AdVideo src={ad.video} poster={ad.image.url} />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- our image host's finished 16:9 picture. The name beside it says all there is to say
        <img className="hc-picture" src={ad.image.url} alt="" width={1280} height={720} loading="lazy" decoding="async" />
      )}
      <div className="hc-menu">
        <MenuButton
          label={t.menu}
          testId="ad-menu"
          buttonClassName="inline-flex h-11 w-11 items-center justify-center rounded-full text-[var(--fanous-color-text-secondary)]"
          items={[
            { id: 'about', label: t.about, icon: <Info className="h-4 w-4" />, testId: 'ad-about', onSelect: () => setOpen('about') },
            { id: 'report', label: t.report, icon: <Flag className="h-4 w-4" />, testId: 'ad-report', onSelect: report },
            { id: 'hide', label: t.hide, icon: <EyeOff className="h-4 w-4" />, testId: 'ad-hide', onSelect: onHide },
          ]}
        >
          <EllipsisVertical className="h-5 w-5" aria-hidden="true" />
        </MenuButton>
      </div>
      <Dialog open={open === 'about'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="max-w-[min(30rem,calc(100vw-2rem))]" aria-describedby={undefined} data-testid="ad-about-dialog">
          <DialogTitle>{t.about}</DialogTitle>
          <dl className="hc-about">
            {aboutAd(ad, lang).map(({ title, body }) => <div key={title}><dt>{title}</dt><dd>{body}</dd></div>)}
          </dl>
          <div className="hc-report-actions">
            <button type="button" className="b b-secondary" onClick={report} data-testid="ad-about-report"><Flag aria-hidden="true" />{t.report}</button>
            <button type="button" className="b b-ghost" onClick={onHide} data-testid="ad-about-hide"><EyeOff aria-hidden="true" />{t.hide}</button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={open === 'report'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="max-w-[min(30rem,calc(100vw-2rem))]" aria-describedby={undefined} data-testid="ad-report-dialog">
          <DialogTitle>{t.report}</DialogTitle>
          {typeof Report === 'function' ? (
            <Report id={ad.id} surface={watch ? 'watch' : 'home'} lang={lang} onClose={close} onSending={(now) => { sending.current = now; }} onHide={onHide} hideLabel={t.hide} />
          ) : (
            <div className="hc-report" aria-busy={Report === null}>
              <p role={Report ? 'alert' : 'status'} data-testid={Report ? 'ad-report-not-loaded' : undefined}>{Report ? t.notLoaded : t.loading}</p>
              <div className="hc-report-actions"><button type="button" className="b b-ghost" onClick={close}>{t.close}</button></div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </aside>
  );
}
