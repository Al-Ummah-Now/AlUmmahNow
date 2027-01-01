import { HelpCard } from '@/components/help/HelpCard';
import { cardClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { AD_POLICY } from '@/lib/ads/policy';
import { AdsFrame } from '../frame';

export const dynamic = 'force-dynamic';

/** Ads › What we refuse: the owner's list (wiki AUN-ADS §10), checked at every approval. */
export default async function AdPolicyPage() {
  if (!(await requireTab('/ads', 'refused'))) return null;
  const { t, locale } = await getI18n();
  return (
    <AdsFrame>
      <HelpCard help="ads.refused" className={cardClass} data-testid="ad-policy">
        <p className="mb-4 max-w-3xl text-sm text-fg-muted">{t('ads.policy.intro')}</p>
        <div className="grid gap-6 lg:grid-cols-2">
          {AD_POLICY.map((part) => (
            <section key={part.id} aria-labelledby={`ad-policy-${part.id}`}>
              <h2 id={`ad-policy-${part.id}`} className="text-lg font-semibold text-fg">{part.title[locale]}</h2>
              <ul className="mt-2 list-disc space-y-1 ps-5 text-fg">
                {part.items.map((item) => <li key={item.en}>{item[locale]}</li>)}
              </ul>
            </section>
          ))}
        </div>
      </HelpCard>
    </AdsFrame>
  );
}
