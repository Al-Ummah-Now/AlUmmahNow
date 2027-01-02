'use client';

/**
 * One ad (wiki AUN-ADS §3): the label and who it is from first, then the picture, headline, line and the sponsor's
 * domain. Only the link leaves, so a touch while scrolling opens nothing. `side`: the narrow card of the video page's column.
 *
 * The inner classes are `hc-`: filter lists hide names like `ad-label`, and a card must never stand without its label.
 */
import { useState } from 'react';
import { ArrowUpRight, EllipsisVertical, EyeOff, Info } from 'lucide-react';
import { fillTemplate, type AdItem, type AdLanguage } from '@al-ummah/shared-types';
import { MenuButton } from '@/components/common/MenuButton';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { aboutAd, adCardText } from '@/lib/ads/text';
import '@/theme/ads.css';

/** Longer than these, a text takes another line on a phone: then there is no room for the sponsor's line on the video page */
const LONG = { headline: 40, name: 24, domain: 22 } as const;
const isFull = (ad: AdItem) => ad.headline.length > LONG.headline || ad.sponsor.name.length > LONG.name || ad.link.domain.length > LONG.domain;

/** `watch`: on the video page, where the card's place is there before it and both have one height */
export function AdCard({ ad, lang, side = false, watch = false, onHide }: { ad: AdItem; lang: AdLanguage; side?: boolean; watch?: boolean; onHide: () => void }) {
  const t = adCardText(lang);
  const [aboutOpen, setAboutOpen] = useState(false);
  return (
    <aside className="ad-card" data-side={side || undefined} data-watch={watch || undefined} data-full={isFull(ad) || undefined} aria-label={fillTemplate(lang, t.region, { sponsor: ad.sponsor.name })} data-testid="ad-card" data-ad={ad.id}>
      <div className="hc-body">
        <p className="hc-top"><span className="hc-label" data-testid="ad-label">{t.label}</span><bdi className="hc-who">{ad.sponsor.name}</bdi></p>
        <h2 className="hc-title" dir="auto">{ad.headline}</h2>
        {ad.body && <p className="hc-line" dir="auto">{ad.body}</p>}
        <a className="hc-link" href={ad.link.url} target="_blank" rel="sponsored noopener noreferrer" data-testid="ad-link">
          <span>{t.open} <bdi dir="ltr">{ad.link.domain}</bdi></span>
          <span className="sr-only">({t.newTab})</span>
          <ArrowUpRight aria-hidden="true" />
        </a>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element -- our image host's finished 16:9 picture */}
      <img className="hc-picture" src={ad.image.url} alt={ad.image.alt} width={1280} height={720} loading="lazy" decoding="async" />
      <div className="hc-menu">
        <MenuButton
          label={t.menu}
          testId="ad-menu"
          buttonClassName="inline-flex h-11 w-11 items-center justify-center rounded-full text-[var(--fanous-color-text-secondary)]"
          items={[
            { id: 'about', label: t.about, icon: <Info className="h-4 w-4" />, testId: 'ad-about', onSelect: () => setAboutOpen(true) },
            { id: 'hide', label: t.hide, icon: <EyeOff className="h-4 w-4" />, testId: 'ad-hide', onSelect: onHide },
          ]}
        >
          <EllipsisVertical className="h-5 w-5" aria-hidden="true" />
        </MenuButton>
      </div>
      <Dialog open={aboutOpen} onOpenChange={setAboutOpen}>
        <DialogContent className="max-w-[min(30rem,calc(100vw-2rem))]" aria-describedby={undefined} data-testid="ad-about-dialog">
          <DialogTitle>{t.about}</DialogTitle>
          <dl className="hc-about">
            {aboutAd(ad, lang).map(({ title, body }) => <div key={title}><dt>{title}</dt><dd>{body}</dd></div>)}
          </dl>
          <div><button type="button" className="b b-secondary" onClick={onHide} data-testid="ad-about-hide"><EyeOff aria-hidden="true" />{t.hide}</button></div>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
