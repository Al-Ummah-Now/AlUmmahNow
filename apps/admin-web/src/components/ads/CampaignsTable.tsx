'use client';

import { AD_CAMPAIGN_STATE_LABELS, AD_SURFACE_LABELS, numberFormat, type AdCampaignState, type AdCampaignView } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { Chip, smallButtonClass } from '@/components/content/parts';
import { DataTable } from '@/components/list/DataTable';
import { linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { AD_STATE_TONE, adDaysText, adNewVersion, adSponsorName } from '@/lib/ads/model';
import { RestoreButton, StopCampaign } from './CampaignActions';

export function AdStateChip({ state, large }: { state: AdCampaignState; large?: boolean }) {
  const { locale } = useLanguage();
  return (
    <Chip tone={AD_STATE_TONE[state]} help="ads.status" large={large} testId="ad-state">
      {AD_CAMPAIGN_STATE_LABELS[state][locale]}
    </Chip>
  );
}

/** The one thing to do next with a campaign, from the list. */
function NextStep({ campaign: c }: { campaign: AdCampaignView }) {
  const { t } = useLanguage();
  if (c.deletedAt) return <RestoreButton kind="campaign" id={c.id} />;
  if (c.requestId) return <Link href={`/approvals/${encodeURIComponent(c.requestId)}`} className={smallButtonClass} data-testid="ad-review">{t('ads.campaign.review')}</Link>;
  if (c.state === 'showing' || c.state === 'scheduled') return <StopCampaign id={c.id} name={c.name} />;
  return <Link href={`/ads/${encodeURIComponent(c.id)}/edit`} className={smallButtonClass} data-testid="ad-edit">{t('ads.campaign.edit')}</Link>;
}

/** The version people see, when there is one: an edit that waits is not what the row is about. */
const current = (c: AdCampaignView) => c.approved ?? c.latest;

/** `totals`: shown and opened of each campaign up to last night; one without is not counted yet. */
export function CampaignsTable({ campaigns, totals, canManage }: { campaigns: AdCampaignView[]; totals: Record<string, { shown: number; opened: number }>; canManage: boolean }) {
  const { t, locale } = useLanguage();
  const n = numberFormat(locale);
  return (
    <DataTable
      rows={campaigns}
      caption={t('ads.tabs.campaigns')}
      testId="ads-table"
      rowProps={(c) => ({ 'data-state': c.state })}
      columns={[
        {
          id: 'campaign',
          header: t('ads.campaign.campaign'),
          primary: true,
          cell: (c) => (
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element -- served by our image host */}
              <img src={current(c).imageUrl} alt="" loading="lazy" className="h-12 w-20 shrink-0 rounded object-cover" />
              <div className="min-w-0">
                <Link href={`/ads/${encodeURIComponent(c.id)}`} className={`${linkClass} own-dir [overflow-wrap:anywhere] font-semibold`} dir="auto">{c.name}</Link>
                <p className="text-sm text-fg-muted [overflow-wrap:anywhere]">{adSponsorName(current(c).sponsor, locale)}</p>
              </div>
            </div>
          ),
        },
        {
          id: 'status',
          header: t('ads.campaign.status'),
          width: 'md:w-52',
          cell: (c) => {
            const newer = adNewVersion(c);
            return (
              <>
                <AdStateChip state={c.state} />
                <p className="mt-1 text-xs text-fg-muted">{adDaysText(current(c), locale)}</p>
                {newer && <p className="mt-1 text-xs text-fg" data-testid="ad-new-version">{t(`ads.campaign.version.${newer}`)}</p>}
              </>
            );
          },
        },
        { id: 'where', header: t('ads.facts.places'), wide: true, width: 'md:w-44', cell: (c) => <span className="text-sm">{current(c).surfaces.map((s) => AD_SURFACE_LABELS[s][locale]).join(t('common.listSep'))}</span> },
        {
          id: 'shown',
          header: t('ads.results.shown'),
          width: 'md:w-28',
          cell: (c) =>
            totals[c.id] ? (
              <Link href={`/ads/${encodeURIComponent(c.id)}/results`} className={`${linkClass} tabular-nums`} aria-label={t('ads.results.openOf', { count: n.format(totals[c.id].shown), name: c.name })} data-testid="ad-results-open">{n.format(totals[c.id].shown)}</Link>
            ) : (
              '—'
            ),
        },
        { id: 'opened', header: t('ads.results.opened'), width: 'md:w-24', cell: (c) => <span className="tabular-nums">{totals[c.id] ? n.format(totals[c.id].opened) : '—'}</span> },
        ...(canManage ? [{ id: 'actions', header: <span className="sr-only">{t('ads.campaign.actions')}</span>, footer: true, align: 'end' as const, width: 'md:w-36', cell: (c: AdCampaignView) => <NextStep campaign={c} /> }] : []),
      ]}
    />
  );
}
