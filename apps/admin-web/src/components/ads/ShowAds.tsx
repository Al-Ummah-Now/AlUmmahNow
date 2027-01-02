'use client';

import { useState } from 'react';
import type { FeatureItem } from '@/lib/api/features';
import { setFeature } from '@/lib/api/features';
import Link from '@/components/AppLink';
import { ActionFeedback, useConfirm } from '@/components/content/actions';
import { HelpCard } from '@/components/help/HelpCard';
import { Switch } from '@/components/Switch';
import { cardClass, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { useRouter } from 'next/navigation';
import { logger } from '@/lib/logger-client';

/** The `ads` switch of the Features page, where the campaigns are. Turning it off is at once; turning it on is asked first. */
export function ShowAds({ feature }: { feature: FeatureItem }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [item, setItem] = useState(feature);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(feature.pending?.requestId ?? null);

  async function change(next: boolean) {
    if (next && !(await confirm({ title: t('ads.show.onTitle'), body: t('ads.show.onBody'), confirmLabel: t('ads.show.onConfirm'), testId: 'ads-on' }))) return;
    setBusy(true);
    setError(null);
    try {
      const result = await setFeature('ads', next, item.version);
      if (result.ok) setItem({ ...item, enabled: result.data.enabled, effective: result.data.enabled, version: result.data.version });
      else if (result.kind === 'pending') setPending(result.requestId);
      else if (result.kind === 'precondition') setError(result.reason?.[locale] ?? t('ads.errors.failed'));
      else if (result.kind === 'changed') {
        if (result.current) setItem({ ...item, ...result.current, effective: result.current.enabled });
        setError(t('ads.errors.version_conflict'));
      } else setError(result.message);
      router.refresh();
    } catch (e) {
      logger.error('[ads] Switch change failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('ads.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard help="ads.show" className={`${cardClass.replace('p-6', 'p-4')} mb-4`} data-testid="ads-show">
      <ActionFeedback error={error} message={null} />
      <div data-setting-exempt="the ads row of the Features page, which the search finds there">
        <Switch testId="ads-switch" checked={item.enabled} disabled={busy || !item.canToggle || !!pending} onChange={(next) => void change(next)} label={t('ads.show.label')} help={t('ads.show.help')} />
      </div>
      {pending && (
        <p className="mt-2 text-sm text-fg-muted">
          {t('ads.show.pending')}{' '}
          <Link href={`/approvals/${encodeURIComponent(pending)}`} className={linkClass}>{t('ads.campaign.openRequest')}</Link>
        </p>
      )}
      {dialog}
    </HelpCard>
  );
}
