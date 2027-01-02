'use client';

import { AD_LIMITS, type AdCampaignView } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { ActionFeedback, ConfirmButton } from '@/components/content/actions';
import { smallButtonClass } from '@/components/content/parts';
import { useLanguage } from '@/i18n/I18nProvider';
import { deleteAdCampaign, proposeAdCampaign, restoreAdCampaign, restoreAdSponsor, stopAdCampaign } from '@/lib/api/ads';
import { useAdsAction } from './useAdsAction';

/** Stops an ad at once; the reason is kept in its history. */
export function StopCampaign({ id, name, label }: { id: string; name: string; label?: string }) {
  const { t } = useLanguage();
  const { run, busy, error } = useAdsAction();
  return (
    <div>
      <ConfirmButton
        label={label ?? t('ads.campaign.stop')}
        busy={busy !== null}
        danger
        withReason
        reasonMinLength={1}
        reasonMaxLength={AD_LIMITS.reason}
        reasonHint={t('ads.campaign.reasonHint')}
        title={t('ads.campaign.stopTitle', { name })}
        body={t('ads.campaign.stopBody')}
        confirmLabel={t('ads.campaign.stop')}
        testId="ad-stop"
        onConfirm={(reason) => run('stop', () => stopAdCampaign(id, reason))}
      />
      <ActionFeedback error={error} message={null} />
    </div>
  );
}

export function RestoreButton({ kind, id }: { kind: 'campaign' | 'sponsor'; id: string }) {
  const { t } = useLanguage();
  const { run, busy, error } = useAdsAction();
  return (
    <div>
      <button type="button" className={smallButtonClass} disabled={busy !== null} onClick={() => void run<unknown>('restore', () => (kind === 'campaign' ? restoreAdCampaign(id) : restoreAdSponsor(id)))} data-testid="ad-restore">
        {t('ads.campaign.restore')}
      </button>
      <ActionFeedback error={error} message={null} />
    </div>
  );
}

/** What can be done with a campaign on its own page. */
export function CampaignActions({ campaign: c, sponsorRefused = false }: { campaign: AdCampaignView; sponsorRefused?: boolean }) {
  const { t } = useLanguage();
  const { run, busy, error, message } = useAdsAction();
  if (c.deletedAt) return <RestoreButton kind="campaign" id={c.id} />;
  const running = c.state === 'showing' || c.state === 'scheduled';
  // The version on the page is approved and shows, or will
  const nothingToSend = c.status === 'approved' && c.approvedRevision === c.latest.revision;
  return (
    <div>
      <ActionFeedback error={error} message={message} testId="ad-feedback" />
      <div className="flex flex-wrap gap-2">
        {c.requestId ? (
          <Link href={`/approvals/${encodeURIComponent(c.requestId)}`} className={smallButtonClass} data-testid="ad-review">{t('ads.campaign.openRequest')}</Link>
        ) : (
          <>
            {!nothingToSend && !sponsorRefused && (
              <ConfirmButton
                label={t('ads.campaign.send')}
                busy={busy === 'send'}
                disabled={busy !== null}
                primary
                withReason
                reasonMinLength={1}
                reasonMaxLength={AD_LIMITS.reason}
                reasonHint={t('ads.campaign.sendHint')}
                title={t('ads.campaign.sendTitle', { name: c.name })}
                body={t('ads.campaign.sendBody')}
                confirmLabel={t('ads.campaign.send')}
                testId="ad-send"
                onConfirm={(reason) => run('send', () => proposeAdCampaign(c.id, c.latest.revision, reason), { success: t('ads.campaign.sent') })}
              />
            )}
            <Link href={`/ads/${encodeURIComponent(c.id)}/edit`} className={smallButtonClass} data-testid="ad-edit">{t('ads.campaign.edit')}</Link>
          </>
        )}
        {running && <StopCampaign id={c.id} name={c.name} />}
        {!running && !c.requestId && (
          <ConfirmButton
            label={t('ads.campaign.delete')}
            busy={busy === 'delete'}
            disabled={busy !== null}
            danger
            title={t('ads.campaign.deleteTitle', { name: c.name })}
            body={t('ads.campaign.deleteBody')}
            confirmLabel={t('ads.campaign.delete')}
            testId="ad-delete"
            onConfirm={() => run('delete', () => deleteAdCampaign(c.id, c.updatedAt))}
          />
        )}
      </div>
    </div>
  );
}
