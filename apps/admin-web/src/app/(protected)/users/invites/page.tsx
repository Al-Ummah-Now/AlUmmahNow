import Link from '@/components/AppLink';
import { listInvites } from '@/lib/api/invites';
import { getContentPermissions } from '@/lib/api/content';
import { listCreatorTierChoices } from '@/lib/api/creators';
import { userTierLabel } from '@/lib/creator-tiers';
import { INVITE_STATUSES, type InviteListStatus, type InviteView } from '@/lib/api/invite-types';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert, linkClass } from '@/components/ui';
import { FilterForm } from '@/components/content/FilterForm';
import { EmptyState, PageHeader, tableWrapClass, tdClass, thClass, wideOnly } from '@/components/content/parts';
import { pickParams, type SearchParams } from '@/components/content/query';
import { InviteActions } from '@/components/invites/InviteActions';
import { InviteStatusChip } from '@/components/invites/InviteStatusChip';
import { UsersFrame } from '../frame';
import { logger } from '@/lib/logger';

import { fillNodes } from '@/components/audit/fill';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { LocalTime } from '@/components/LocalTime';
import { CellTime } from '@/components/list/Cell';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
export const dynamic = 'force-dynamic';

const DAY = 86_400_000;

/** Invites: people invited by email, with their status and Resend / Copy link / Revoke / Restore. */
export default async function InvitesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/users', 'invites'))) return null;
  const params = pickParams(await searchParams, { q: 'text', status: INVITE_STATUSES, cursor: 'text' });
  const { t, locale } = await getI18n();

  const pageSize = await tablePageSize('invites', params);
  let data: { items: InviteView[]; nextCursor: string | null } | null = null;
  let canManage = false;
  // Each invite shows the tier it gave (no tier stored: the current default tier)
  let choices: Awaited<ReturnType<typeof listCreatorTierChoices>> | null = null;
  try {
    const [list, permissions] = await Promise.all([listInvites({ status: params.status as InviteListStatus | undefined, q: params.q, cursor: params.cursor, limit: pageSize }), getContentPermissions()]);
    data = list;
    canManage = permissions.includes('users:manage');
    choices = await listCreatorTierChoices().catch(() => null);
  } catch (e) {
    logger.error('[invites] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }

  const tierName = (assigned: string | null) => {
    const id = assigned ?? choices?.defaultTierId ?? '';
    return userTierLabel(choices?.items.find((tier) => tier.id === id) ?? { id }, locale, t);
  };

  return (
    <UsersFrame t={t} locale={locale} canManageUsers={canManage} inviteButtonTestId="invite-new">
      <PageHeader locale={locale} title={t('invites.title')} subtitle={t('invites.subtitle')} t={t} inArea />
      <FilterForm
        action="/users/invites"
        label={t('invites.title')}
        testId="invites-filters"
        values={params}
        fields={[
          { kind: 'search', name: 'q', label: t('invites.searchLabel'), suggest: 'invite' },
          { kind: 'select', name: 'status', label: t('invites.statusLabel'), options: INVITE_STATUSES.map((s) => ({ value: s, label: t(`invites.status.${s}`) })) },
        ]}
      />
      {!data && <ErrorAlert testId="invites-error">{t('content.loadFailed')}</ErrorAlert>}
      {data && data.items.length === 0 && <EmptyState>{t('content.empty')}</EmptyState>}
      {data && data.items.length > 0 && (
        <div className={tableWrapClass}>
          <table className="w-full max-md:block" data-testid="invites-table">
            <caption className="sr-only">{t('invites.tableCaption')}</caption>
            <thead className="border-b border-border max-md:hidden">
              <tr>
                <th className={thClass} scope="col">{t('invites.colPerson')}</th>
                <th className={thClass} scope="col">{t('invites.colStatus')}</th>
                <th className={`${thClass} ${wideOnly}`} scope="col">{t('invites.colChannels')}</th>
                <th className={`${thClass} ${wideOnly}`} scope="col">{t('invites.colInvited')}</th>
                <th className={thClass} scope="col">{t('invites.colActions')}</th>
              </tr>
            </thead>
            <tbody className="max-md:block">
              {data.items.map((inv) => {
                const daysLeft = inv.purgeAfter ? Math.max(0, Math.ceil((Date.parse(inv.purgeAfter) - Date.now()) / DAY)) : null;
                return (
                  <tr key={inv.id} className="border-b border-border last:border-0 max-md:flex max-md:flex-col max-md:gap-2 max-md:p-4" data-testid="invite-row" data-invite-id={inv.id} data-user-id={inv.userId} data-status={inv.status}>
                    <td className={`${tdClass} max-md:p-0`}>
                      <Link href={`/users/${encodeURIComponent(inv.userId)}`} className={`${linkClass} font-medium break-words`} dir="ltr" data-testid="invite-user-link">
                        {inv.email}
                      </Link>
                      {inv.name && <span className="block text-sm text-fg-muted" dir="auto">{inv.name}</span>}
                    </td>
                    <td className={`${tdClass} max-md:p-0`}>
                      <div className="flex flex-col items-start gap-1">
                        <InviteStatusChip status={inv.status} t={t} />
                        {inv.status === 'invited' && inv.expiresAt && <span className="text-xs text-fg-muted">{fillNodes(t('invites.expiresAt'), { date: <LocalTime value={inv.expiresAt} /> })}</span>}
                        {inv.delivery === 'sent' && <span className="text-xs text-fg-muted">{inv.emailSent ? t('invites.emailSent', { count: inv.sendCount }) : t('invites.emailNotSent')}</span>}
                        {inv.pendingOp && !inv.opError && <span className="text-xs text-fg-muted">{t('invites.pending')}</span>}
                        {(inv.deliveryError || inv.opError) && <span className="text-xs text-danger-fg break-words" dir="ltr">{inv.opError ?? inv.deliveryError}</span>}
                        {inv.deletedAt && <span className="text-xs text-fg-muted">{inv.purgeRequestedAt ? t('invites.queuedPurge') : t('invites.daysLeft', { days: daysLeft ?? 0 })}</span>}
                        {inv.deletedReason && <span className="text-xs text-fg-muted" dir="auto">{inv.deletedReason}</span>}
                      </div>
                    </td>
                    <td className={`${tdClass} ${wideOnly} text-sm`}>
                      <div className="flex flex-col gap-1">
                        <span className="text-fg-muted" data-testid="invite-tier">{t('invites.tierLine', { tier: tierName(inv.tierId) })}{inv.authRoles.includes('Scholar') ? `${t('common.sep')}${t('invites.scholar')}` : ''}</span>
                        {inv.channels.map((ch) => (
                          <Link key={ch.id} href={`/channels/${encodeURIComponent(ch.id)}`} className={linkClass} dir="auto" data-testid="invite-channel">
                            {ch.name}{ch.handle ? ` (@${ch.handle})` : ''}
                          </Link>
                        ))}
                      </div>
                    </td>
                    <td className={`${tdClass} ${wideOnly} text-sm text-fg-muted whitespace-nowrap`}>
                      <CellTime value={inv.createdAt} />
                      {inv.createdByEmail && <span className="block text-xs" dir="ltr">{t('invites.byWhom', { who: inv.createdByEmail })}</span>}
                    </td>
                    <td className={`${tdClass} max-md:p-0`}>
                      <InviteActions invite={inv} canManage={canManage} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && <TablePager table="invites" position={{ kind: 'cursor', cursor: params.cursor ?? null, nextCursor: data.nextCursor }} pageSize={pageSize} shown={data.items.length} testId="invites-pager" />}
      <div id={settingAnchorId('users-invites')} className={`${SETTING_SECTION_CLASS} mt-6`}>
        <RelatedSettings settingId="users-invites" className="rounded-lg border border-border bg-surface p-4" />
      </div>
    </UsersFrame>
  );
}
