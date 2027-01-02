'use client';

import { useState } from 'react';
import type { AdExclusionType } from '@al-ummah/shared-types';
import { ActionFeedback } from '@/components/content/actions';
import { HelpCard } from '@/components/help/HelpCard';
import { Switch } from '@/components/Switch';
import { cardClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { setNoAds } from '@/lib/api/ads';
import { useAdsAction } from './useAdsAction';

/** On a video's or a channel's page: no ads beside it. */
export function NoAds({ type, id, excluded }: { type: AdExclusionType; id: string; excluded: boolean }) {
  const { t } = useLanguage();
  const { run, busy, error } = useAdsAction();
  const [on, setOn] = useState(excluded);
  async function change(next: boolean) {
    const result = await run('exclude', () => setNoAds(type, id, next));
    if (result.ok) setOn(result.data.excluded);
  }
  return (
    <HelpCard help="ads.no-ads" className={cardClass} data-testid="no-ads">
      <ActionFeedback error={error} message={null} />
      <Switch testId="no-ads-switch" checked={on} disabled={busy} onChange={(next) => void change(next)} label={t(`ads.noAds.${type}`)} help={t('ads.noAds.help')} />
    </HelpCard>
  );
}
