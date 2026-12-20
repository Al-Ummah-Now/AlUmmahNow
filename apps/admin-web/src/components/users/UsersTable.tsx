'use client';

import { useState } from 'react';
import Link from '@/components/AppLink';
import { useRouter } from 'next/navigation';
import type { AdminUserRow, CreatorTier, CreatorTierBulkResult } from '@al-ummah/shared-types';
import type { GovernedResult } from '@/lib/api/errors';
import { isUnexpectedFailure, tierActionMessage, tierChangeMessage, tiersHref, userTierLabel } from '@/lib/creator-tiers';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type Translator } from '@/i18n/translate';
import { ErrorAlert, fieldClass, linkClass } from '@/components/ui';
import { Chip, smallButtonClass, tableWrapClass, tdClass, thClass, wideOnly } from '@/components/content/parts';
import { InviteStatusChip } from '@/components/invites/InviteStatusChip';
import { CreatorTierControl, type SetTierAction } from '@/components/creators/CreatorTierControl';
import { SentForApproval } from '@/components/workflows/SentForApproval';
import { TierChangeDialog } from '@/components/creators/TierChangeDialog';
import { pendingFor, type PendingRequests } from '@/lib/workflows';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import { adminUserName } from '@/lib/user-name';
import { UserAvatar } from './UserAvatar';
import { Select } from '@/components/select/Select';


import { EmailText } from '@/components/EmailText';
import { Sep } from '@/components/Sep';
import { Tip } from '@/components/help/Tip';
import { CellCopy, CellTime, CellValue } from '@/components/list/Cell';
import { col } from '@/components/list/columns';
/** Banned / active, profile deleted, and the invite's status when not signed in yet. */
function StatusChips({ user, t }: { user: AdminUserRow; t: Translator }) {
  return (
    <div className="flex flex-wrap gap-1">
      {user.isBanned ? <Chip help="users.banned" tone="bad" testId="chip-banned">{t('users.banned')}</Chip> : <span className="text-fg-subtle text-sm">{t('users.active')}</span>}
      {user.profileDeleted && <Chip help="users.profile-deleted" tone="neutral">{t('users.profileDeleted')}</Chip>}
      {user.invite && user.invite.status !== 'active' && <InviteStatusChip status={user.invite.status} t={t} />}
    </div>
  );
}

export type BulkSetTierAction = (userIds: string[], tierId: string | null) => Promise<GovernedResult<CreatorTierBulkResult>>;

export interface UsersTableProps {
  items: AdminUserRow[];
  /** The tier definitions; null when they could not be loaded (the tier column is then read-only text) */
  tiers: CreatorTier[] | null;
  /** creators:manage: change tiers, one row or the selected rows */
  canManage: boolean;
  /** Server actions (lib/api/creators), passed down from the page */
  setTier: SetTierAction;
  bulkSetTier: BulkSetTierAction;
  /** Tier changes waiting for approval, by target (user:<id>) */
  pending?: PendingRequests;
}

/**
 * The Users list: each videos user with their status, their creator tier
 * (where it came from, changed in place) and this week's upload-limit hits,
 * which link to that tier on the Tiers page. With creators:manage, rows are
 * selectable for a bulk tier change; super admins are not, since their
 * Unlimited is automatic. Every change is confirmed with its effect.
 */
export function UsersTable({ items, tiers, canManage, setTier, bulkSetTier, pending = {} }: UsersTableProps) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkTier, setBulkTier] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const bulk = canManage && tiers !== null;
  const selectable = items.filter((u) => u.creator?.origin !== 'super_admin');
  const chosen = selectable.filter((u) => selected.has(u.id));
  const allSelected = selectable.length > 0 && chosen.length === selectable.length;
  const tierById = new Map((tiers ?? []).map((tier) => [tier.id, tier]));
  const bulkTarget = tierById.get(bulkTier) ?? null;
  const n = (value: number) => formatNumber(value, locale);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function applyBulk() {
    setConfirming(false);
    setBusy(true);
    setError(null);
    setNotice(null);
    let result: GovernedResult<CreatorTierBulkResult>;
    try {
      result = await bulkSetTier(chosen.map((u) => u.id), bulkTier);
    } catch (e) {
      result = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    setBusy(false);
    if (result.ok === 'sent') {
      setSent(result.requestId);
      setSelected(new Set());
      setBulkTier('');
      router.refresh();
      return;
    }
    if (!result.ok) {
      logger.warn('[users] Bulk tier change failed', { status: result.status, code: result.code, users: chosen.length });
      if (isUnexpectedFailure(result)) reportError(new Error(`Bulk creator tier change failed: ${result.status} ${result.code ?? ''}`.trim()), { kind: 'fetch', status: result.status, shown: true });
      setError(t(tierActionMessage(result)));
      return;
    }
    const parts = [t('creators.bulkChanged', { count: n(result.data.changed.length) })];
    if (result.data.unchanged.length) parts.push(t('creators.bulkUnchanged', { count: n(result.data.unchanged.length) }));
    if (result.data.skippedSuperAdmin.length) parts.push(t('creators.bulkSkipped', { count: n(result.data.skippedSuperAdmin.length) }));
    setSent(null);
    setNotice(parts.join(' '));
    setSelected(new Set());
    setBulkTier('');
    router.refresh();
  }

  return (
    <div className="space-y-3">
      {bulk && (
        <div className="flex flex-wrap items-end gap-3" role="toolbar" aria-label={t('creators.bulkLabel')} data-testid="users-bulk">
          <span className="text-sm text-fg-muted tabular-nums self-center" aria-live="polite" data-testid="users-selected">
            {t('creators.selected', { count: n(chosen.length) })}
          </span>
          <label className="flex flex-col gap-1 text-sm text-fg-muted">
            {t('creators.bulkTier')}
            <Select value={bulkTier} onChange={(e) => setBulkTier(e.target.value)} className={`${fieldClass} py-1 text-sm`} data-testid="users-bulk-tier">
              <option value="">{t('creators.bulkChoose')}</option>
              {tiers.map((tier) => (
                <option key={tier.id} value={tier.id}>{userTierLabel(tier, locale, t)}</option>
              ))}
            </Select>
          </label>
          <button
            type="button"
            className={smallButtonClass}
            disabled={!chosen.length || !bulkTier || busy}
            onClick={() => setConfirming(true)}
            data-testid="users-bulk-apply"
          >
            {busy ? t('creators.saving') : t('creators.bulkApply')}
          </button>
        </div>
      )}
      {error && <ErrorAlert testId="users-bulk-error">{error}</ErrorAlert>}
      {sent && <SentForApproval requestId={sent} testId="users-bulk-sent" />}
      {notice && <p role="status" className="text-success-fg text-sm" data-testid="users-bulk-notice">{notice}</p>}

      <div className={`${tableWrapClass} max-md:overflow-visible`}>
        <table role="table" className="aun-fit w-full max-md:block" data-testid="users-table">
          <caption className="sr-only">{t('users.tableCaption')}</caption>
          <thead role="rowgroup" className={bulk ? "border-b border-border max-md:block" : "border-b border-border max-md:sr-only"}>
            <tr role="row" className="max-md:block">
              {bulk && (
                <th role="columnheader" scope="col" className={`${thClass} w-10 ${col.check} max-md:block max-md:w-auto`}>
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label={t('creators.selectAll')}
                      checked={allSelected}
                      disabled={!selectable.length}
                      onChange={() => setSelected(allSelected ? new Set() : new Set(selectable.map((u) => u.id)))}
                      className="h-4 w-4 accent-accent"
                      data-testid="users-select-all"
                    />
                    <span className="md:sr-only">{t('creators.selectAll')}</span>
                  </label>
                </th>
              )}
              <th role="columnheader" className={`${thClass} max-md:sr-only`} scope="col">{t('users.colUser')}</th>
              <th role="columnheader" className={`${thClass} ${wideOnly} md:w-[24%]`} scope="col">{t('users.colEmail')}</th>
              <th role="columnheader" className={`${thClass} ${wideOnly} ${col.status}`} scope="col">{t('users.colStatus')}</th>
              <th role="columnheader" className={`${thClass} max-md:sr-only md:w-60`} scope="col">{t('creators.colTier')}</th>
              <th role="columnheader" className={`${thClass} ${wideOnly} ${col.date}`} scope="col">{t('users.colCreated')}</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-md:block">
            {items.map((u) => {
              const name = adminUserName(u, t('auditLog.unknownUser'));
              const creator = u.creator;
              const tier = creator?.assignment ? tierById.get(creator.assignment.tierId) ?? null : null;
              const limited = tier && !tier.unlimited ? tier : null;
              // Super admins always have Unlimited, so they cannot be picked for a bulk tier change; the Tip says why
              const locked = creator?.origin === 'super_admin';
              const selectBox = (
                <input
                  type="checkbox"
                  aria-label={t('creators.selectUser', { name })}
                  checked={selected.has(u.id)}
                  disabled={locked}
                  onChange={() => toggle(u.id)}
                  className="h-4 w-4 accent-accent"
                  data-testid="user-select"
                />
              );
              return (
                <tr
                  key={u.id}
                  role="row"
                  className={`border-b border-border last:border-0 hover:bg-surface-hover align-top max-md:grid ${bulk ? 'max-md:grid-cols-[auto_minmax(0,1fr)]' : 'max-md:grid-cols-[minmax(0,1fr)]'}`}
                  data-testid="user-row"
                  data-user-id={u.id}
                  data-needs-tier={creator?.needsTier ? 'true' : 'false'}
                >
                  {bulk && (
                    <td role="cell" className={tdClass}>
                      {locked ? <Tip text={t('creators.superAdminLocked')}>{selectBox}</Tip> : selectBox}
                    </td>
                  )}
                  <td role="cell" className={tdClass}>
                    <div className="flex items-center gap-3 min-w-0">
                      <UserAvatar
                        src={u.avatarUrl}
                        name={name}
                        initialsName={adminUserName(u)}
                        label={t('users.avatarLabel', { name })}
                        mobileHidden
                        testId="user-avatar-fallback"
                      />
                      <div className="min-w-0">
                        <CellValue value={name} testId="user-name-cell" copyTestId="user-name-copy">
                          <Link href={`/users/${encodeURIComponent(u.id)}`} className={`${linkClass} font-medium`} dir="auto" data-testid="user-link">
                            {name}
                          </Link>
                        </CellValue>
                        {u.email && <EmailText email={u.email} className="block md:hidden text-xs text-fg-muted ![overflow-wrap:anywhere]" />}
                        {/* Phones: the status column is hidden, so its chips sit under the name */}
                        <div className="md:hidden mt-1"><StatusChips user={u} t={t} /></div>
                      </div>
                    </div>
                  </td>
                  <td role="cell" className={`${tdClass} ${wideOnly} text-sm text-fg`}>
                    {u.email ? <CellValue value={u.email} kind="email" copyTestId="user-email-copy"><EmailText email={u.email} /></CellValue> : t('content.none')}
                  </td>
                  <td role="cell" className={`${tdClass} ${wideOnly}`}>
                    <CellCopy value={[u.isBanned ? t('users.banned') : t('users.active'), u.profileDeleted ? t('users.profileDeleted') : null].filter(Boolean).join(t('common.sep'))}>
                      <StatusChips user={u} t={t} />
                    </CellCopy>
                  </td>
                  <td role="cell" className={`${tdClass} text-sm max-md:col-span-full min-w-0 `} data-testid="user-tier-cell">
                    {creator && tiers ? (
                      <CreatorTierControl
                        userId={u.id}
                        userName={name}
                        current={creator.assignment && creator.origin ? { ...creator.assignment, origin: creator.origin, assignedByName: creator.assignedByName } : null}
                        tiers={tiers}
                        canManage={canManage}
                        needsTier={creator.needsTier}
                        setTier={setTier}
                        pendingRequest={pendingFor(pending, `user:${u.id}`)}
                        floatingPicker
                        noticeClassName="max-w-36 sm:max-w-52"
                      />
                    ) : (
                      <span className="text-fg-muted">{t('content.none')}</span>
                    )}
                    {creator && creator.limitHits7d > 0 && (
                      <div className="mt-1 text-xs">
                        <span className="font-semibold text-warning-fg" data-testid="user-limit-hits">{t('creators.hitsWeek', { count: n(creator.limitHits7d) })}</span>
                        {limited && (
                          <>
                            <Sep />
                            <Link href={tiersHref(limited.id)} className={`${linkClass} underline`} data-testid="user-raise-limit">
                              {t('creators.raiseLimit', { tier: userTierLabel(limited, locale, t) })}
                            </Link>
                          </>
                        )}
                      </div>
                    )}
                  </td>
                  <td role="cell" className={`${tdClass} ${wideOnly} text-sm text-fg-muted`}>{u.createdAt ? <CellTime value={u.createdAt} copyTestId="user-created-copy" /> : t('content.none')}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {bulk && (
        <TierChangeDialog
          open={confirming}
          title={t('creators.confirmAssignTitle')}
          body={tierChangeMessage(bulkTarget, t, locale, { count: chosen.length })}
          warning={null}
          confirmLabel={t('creators.assignTier', { tier: bulkTarget ? userTierLabel(bulkTarget, locale, t) : '' })}
          danger={false}
          testId="users-bulk-change"
          onCancel={() => setConfirming(false)}
          onConfirm={() => void applyBulk()}
        />
      )}
    </div>
  );
}
