import { AD_IMAGE, AD_LANGUAGES, AD_LANGUAGE_LABELS, AD_PLATFORM_LABELS, AD_SURFACE_LABELS, AD_WEIGHT_LABELS, type AdRevisionView, type AdText } from '@al-ummah/shared-types';
import { linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { adDaysText, adSponsorName } from '@/lib/ads/model';
import { AdCardPreview } from './AdCardPreview';

/** The picture as it is kept: a phone's card shows its middle only, a wider page all of it. */
function WholePicture({ revision: r, label, locale }: { revision: AdRevisionView; label: string; locale: Locale }) {
  const alt = (r.texts[locale] ?? r.texts.en ?? r.texts.ar)?.alt ?? '';
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1 text-xs text-fg-muted">{label}</figcaption>
      {/* eslint-disable-next-line @next/next/no-img-element -- served by our image host */}
      <img src={r.imageUrl} alt={alt} width={AD_IMAGE.width} height={AD_IMAGE.height} className="h-auto w-full rounded border border-border" data-testid="ad-whole-picture" />
    </figure>
  );
}

/** One version of a campaign: its card in each of its languages, its whole picture, who paid, what it opens, where and when. `before`: the version people see now, whose picture is shown too when it is another one. */
export function CampaignFacts({ revision: r, before, t, locale }: { revision: AdRevisionView; before?: AdRevisionView | null; t: Translator; locale: Locale }) {
  const names = <K extends string>(labels: Readonly<Record<K, AdText>>, keys: readonly K[]) => keys.map((key) => labels[key][locale]).join(t('common.listSep'));
  const old = before && before.imageKey !== r.imageKey ? before : null;
  const facts: [string, React.ReactNode][] = [
    [
      t('ads.facts.sponsor'),
      <>
        {adSponsorName(r.sponsor, locale)}
        {t('common.sep')}
        {t(`ads.sponsors.kinds.${r.sponsor.kind}`)}
        <br />
        <a href={r.sponsor.website} target="_blank" rel="noopener noreferrer" dir="ltr" className={linkClass} data-testid="ad-sponsor-site">{r.sponsor.website}</a>
      </>,
    ],
    [t('ads.facts.paidBy'), (locale === 'ar' ? r.paidByAr : r.paidByEn) ?? adSponsorName(r.sponsor, locale)],
    [
      t('ads.facts.opens'),
      <a key="link" href={r.linkUrl} target="_blank" rel="noopener noreferrer" dir="ltr" className={linkClass} data-testid="ad-link">
        {r.linkUrl}
      </a>,
    ],
    [t('ads.facts.places'), names(AD_SURFACE_LABELS, r.surfaces)],
    [t('ads.facts.platforms'), names(AD_PLATFORM_LABELS, r.platforms)],
    [t('ads.facts.languages'), names(AD_LANGUAGE_LABELS, r.languages)],
    [t('ads.facts.dates'), adDaysText(r, locale)],
    [t('ads.facts.weight'), AD_WEIGHT_LABELS[r.weight][locale]],
  ];
  return (
    <>
      <div className="space-y-3">
        {AD_LANGUAGES.filter((language) => r.languages.includes(language)).map((language) => {
          const texts = r.texts[language];
          return texts && <AdCardPreview key={language} name={AD_LANGUAGE_LABELS[language][locale]} ad={{ language, sponsor: adSponsorName(r.sponsor, language), headline: texts.headline, body: texts.body, alt: texts.alt, imageUrl: r.imageUrl, linkUrl: r.linkUrl }} />;
        })}
      </div>
      <div className={`mt-3 grid gap-3 ${old ? 'sm:grid-cols-2' : ''}`}>
        {old && <WholePicture revision={old} label={t('ads.facts.pictureNow')} locale={locale} />}
        <WholePicture revision={r} label={t(old ? 'ads.facts.pictureNew' : 'ads.facts.picture')} locale={locale} />
      </div>
      <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm" data-testid="ad-facts">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="min-w-0 text-fg [overflow-wrap:anywhere]"><bdi>{value}</bdi></dd>
          </div>
        ))}
      </dl>
    </>
  );
}
