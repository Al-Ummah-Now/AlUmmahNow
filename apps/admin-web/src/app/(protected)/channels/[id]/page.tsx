import Link from '@/components/AppLink';
import { notFound } from 'next/navigation';
import { getChannel, getChannelDesign, getCollaborations, getChannelLabelHistory, getChannelMoveOffers, getChannelTeam, getContentPermissions, type ChannelLabelEvent } from '@/lib/api/content';
import type { AdminChannelTeamView, AdminCollaborationPage, BulkTranscribeRun, ChannelDesignAdminView } from '@al-ummah/shared-types';
import { NoAdsCard } from '@/components/ads/NoAdsCard';
import { CollaborationsCard } from '@/components/content/CollaborationsCard';
import { ChannelDesignCard } from './ChannelDesignCard';
import { ChannelTeamPanel } from './ChannelTeamPanel';
import { TranscribeMissingCard } from './TranscribeMissingCard';
import { getTranscribeRun } from '@/lib/api/transcribe-missing';
import { getAdminSession } from '@/lib/auth';
import { isSuperAdmin } from '@/lib/roles';
import type { AdminChannelMoveOffer } from '@al-ummah/shared-types';
import type { AdminContentPermission, ChannelDetailView } from '@/lib/api/content-types';
import { AdminApiError } from '@/lib/api/errors';
import { getI18n } from '@/i18n/server';
import { formatStat } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { AuditCard } from '@/components/audit/AuditCard';
import { BackLink, Chip, MonoId, Notice, ReportsCard, StatGrid, smallButtonClass } from '@/components/content/parts';
import { JobsPanel } from '@/components/content/jobs';
import { logger } from '@/lib/logger';
import { ChannelActions } from './ChannelActions';
import { adminUserName } from '@/lib/user-name';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
export const dynamic = 'force-dynamic';

export default async function ChannelPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { t, locale } = await getI18n();
  const back = <BackLink href="/channels" label={t('content.back', { section: t('channels.title') })} />;

  let channel: ChannelDetailView | null = null;
  let permissions: AdminContentPermission[] = [];
  let labelHistory: ChannelLabelEvent[] = [];
  let moveOffers: AdminChannelMoveOffer[] | null = [];
  let design: ChannelDesignAdminView | null = null;
  let team: AdminChannelTeamView | null = null;
  let collaborations: AdminCollaborationPage | null = null;
  /** null: no card (not a super admin, a deleted channel, or transcription is off) */
  let transcribe: { run: BulkTranscribeRun | null | undefined } | null = null;
  try {
    [channel, permissions] = await Promise.all([getChannel(id), getContentPermissions()]);
    // The label history is extra: a failure leaves it out, never the page
    labelHistory = await getChannelLabelHistory(id).catch((e: unknown) => {
      logger.warn('[channels] Label history not loaded', { id, error: e instanceof Error ? e.message : String(e) });
      return [];
    });
    // The design panel too: it says so when it can't be read
    design = channel.isDeleted ? null : await getChannelDesign(id).catch((e: unknown) => {
      logger.warn('[channels] Channel design not loaded', { id, error: e instanceof Error ? e.message : String(e) });
      return null;
    });
    team = channel.isDeleted ? null : await getChannelTeam(id).catch((e: unknown) => {
      logger.warn('[channels] Channel team not loaded', { id, error: e instanceof Error ? e.message : String(e) });
      return null;
    });
    collaborations = channel.isDeleted ? null : await getCollaborations('channels', id).catch((e: unknown) => {
      logger.warn('[channels] Collaborations not loaded', { id, error: e instanceof Error ? e.message : String(e) });
      return null;
    });
    if (!channel.isDeleted && isSuperAdmin((await getAdminSession())?.user.role)) {
      transcribe = await getTranscribeRun(id).then(({ off, run }) => (off ? null : { run }), (e: unknown) => {
        logger.warn('[channels] Transcription run not loaded', { id, error: e instanceof Error ? e.message : String(e) });
        return { run: undefined };
      });
    }
    // So is the owner's open offer: its card says so when it can't be read
    if (permissions.includes('channels:transfer') && !channel.isDeleted) {
      moveOffers = await getChannelMoveOffers(id).catch((e: unknown) => {
        logger.error('[channels] Move offers not loaded', { id, error: e instanceof Error ? e.message : String(e) });
        return null;
      });
    }
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    logger.error('[channels] Failed to load channel', { id, error: e instanceof Error ? e.message : String(e) });
  }
  if (!channel) {
    return (
      <div>
        {back}
        <ErrorAlert testId="channel-error">{t('content.detailFailed')}</ErrorAlert>
      </div>
    );
  }

  const ch = channel;
  const videosHref = `/videos?channelId=${encodeURIComponent(ch.id)}`;
  const playlistsHref = `/playlists?channelId=${encodeURIComponent(ch.id)}`;
  return (
    <div data-testid="channel-detail" data-channel-id={ch.id} data-suspended={ch.isSuspended ? 'true' : 'false'}>
      {back}

      <div className="relative mb-6 overflow-hidden rounded-lg border border-border bg-surface">
        {ch.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- remote cover from the images CDN
          <img src={ch.coverUrl} alt="" className="h-28 sm:h-40 w-full object-cover" />
        ) : (
          <div className="h-20 sm:h-28 bg-surface-2" aria-hidden="true" />
        )}
        <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-end gap-4">
          {ch.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- remote avatar from the images CDN
            <img src={ch.avatarUrl} alt="" className="-mt-14 sm:-mt-16 h-20 w-20 rounded-full border-4 border-surface object-cover bg-surface-2" />
          ) : (
            <span aria-hidden="true" className="-mt-14 sm:-mt-16 h-20 w-20 rounded-full border-4 border-surface bg-surface-2 block" />
          )}
          <div className="min-w-0 flex-1">
            <h1 className="own-dir text-2xl sm:text-3xl font-bold text-fg break-words" dir="auto" data-testid="channel-name">
              {ch.name || ch.id}
            </h1>
            <p className="text-fg-muted text-sm flex flex-wrap gap-x-3 gap-y-1">
              {ch.handle && <span dir="ltr" data-testid="channel-handle">@{ch.handle}</span>}
              <MonoId value={ch.id} max={40} />
            </p>
          </div>
          <div className="flex flex-wrap gap-1">
            {ch.isSuspended && <Chip help="channels.suspended" tone="bad" large>{t('channels.suspended')}</Chip>}
            {ch.isVerified && <Chip help="channels.verified" tone="good" large>{t('channels.verified')}</Chip>}
            {ch.isMain && <Chip help="channels.main" tone="info" large>{t('channels.main')}</Chip>}
            {ch.isPrivate && <Chip help="channels.private" tone="neutral" large>{t('channels.private')}</Chip>}
            {ch.isDeleted && <Chip help="content.deleted" tone="neutral" large>{t('channels.deleted')}</Chip>}
          </div>
        </div>
      </div>

      {ch.isDeleted && (
        <Notice tone="bad" testId="channel-deleted">
          {t('deleted.deletedNotice')}{' '}
          <Link href="/deleted?kind=channel" className={linkClass}>{t('deleted.viewDeleted')}</Link>
        </Notice>
      )}
      {ch.isSuspended && ch.suspension && (
        <Notice tone="bad" testId="channel-suspended-banner">
          <p>{fillNodes(t('channels.suspendedBanner'), { date: <LocalTime value={ch.suspension.at} withTime /> })}</p>
          {ch.suspension.reason && <p className="text-sm mt-1" dir="auto">{t('channels.suspendedReason', { reason: ch.suspension.reason })}</p>}
        </Notice>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          <HelpCard help="channels.stats" className={cardClass} aria-label={t('channels.statVideos')}>
            <StatGrid
              stats={[
                { label: t('channels.statVideos'), value: formatStat(ch.stats.videos, locale), testId: 'stat-videos', href: videosHref, linkTestId: 'stat-videos-link' },
                { label: t('channels.statSubscribers'), value: formatStat(ch.stats.subscribers, locale) },
                { label: t('channels.statViews'), value: formatStat(ch.stats.views, locale) },
                { label: t('channels.statPlaylists'), value: formatStat(ch.stats.playlists, locale), href: playlistsHref, linkTestId: 'stat-playlists-link' },
              ]}
            />
            <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-fg-muted">{t('channels.ownerLink')}</dt>
                <dd>
                  {ch.ownerId ? (
                    <Link href={`/users/${encodeURIComponent(ch.ownerId)}`} className={`${linkClass} break-all`} data-testid="channel-owner-link">
                      {adminUserName({ ...ch.owner, email: ch.owner?.email || ch.ownerEmail, id: ch.ownerId }, t('auditLog.unknownUser'))}
                    </Link>
                  ) : (
                    t('content.none')
                  )}
                  {ch.ownerEmail && <span className="block text-fg-muted" dir="ltr">{ch.ownerEmail}</span>}
                  {ch.ownerId && !ch.owner && <span className="block text-fg-subtle">{t('channels.ownerUnknown')}</span>}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">{t('content.created')}</dt>
                <dd className="text-fg">{ch.createdAt ? <LocalTime value={ch.createdAt} withTime /> : t('content.none')}</dd>
              </div>
            </dl>
            <nav aria-label={t('channels.contentNav')} className="mt-4 flex flex-wrap gap-2">
              <Link href={videosHref} className={smallButtonClass} data-testid="channel-videos-link">
                {t('channels.viewVideos')}
              </Link>
              <Link href={playlistsHref} className={smallButtonClass} data-testid="channel-playlists-link">
                {t('channels.viewPlaylists')}
              </Link>
              <Link href={`/community?channelId=${encodeURIComponent(ch.id)}`} className={smallButtonClass} data-testid="channel-posts-link">
                {t('channels.viewPosts')}
              </Link>
              <Link href={`/moderation?entity_type=channel&entity_id=${encodeURIComponent(ch.id)}`} className={smallButtonClass} data-testid="channel-reports-link">
                {t('channels.viewReports')}
              </Link>
            </nav>
          </HelpCard>

          <ChannelActions
            channel={{
              id: ch.id,
              name: ch.name,
              nameLocalized: ch.nameLocalized,
              handle: ch.handle,
              description: ch.description,
              descriptionLocalized: ch.descriptionLocalized,
              isVerified: ch.isVerified,
              verificationKind: ch.verificationKind ?? null,
              isSuspended: ch.isSuspended,
              isDeleted: ch.isDeleted,
              ownerId: ch.ownerId,
              videos: ch.stats.videos,
              playlists: ch.stats.playlists,
            }}
            permissions={permissions}
            labelHistory={labelHistory}
            moveOffers={moveOffers}
          />
          {!ch.isDeleted && <ChannelTeamPanel channelId={ch.id} initial={team} canManage={permissions.includes('channels:manage')} />}
          {!ch.isDeleted && <CollaborationsCard of="channels" id={ch.id} page={collaborations} canManage={permissions.includes('videos:manage')} />}
          {!ch.isDeleted && <NoAdsCard type="channel" id={ch.id} />}
          {!ch.isDeleted && <ChannelDesignCard channelId={ch.id} view={design} canReset={permissions.includes('channels:manage')} />}
          {transcribe && <TranscribeMissingCard channelId={ch.id} run={transcribe.run} />}
        </div>

        <div className="space-y-6">
          <JobsPanel jobs={ch.jobs} permissions={permissions} />
          <ReportsCard reports={ch.reports} t={t} locale={locale} />
          <AuditCard entries={ch.audit} t={t} locale={locale} />
        </div>
      </div>
    </div>
  );
}
