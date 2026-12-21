'use client';

/**
 * Channel team management panel on admin-web /channels/[id]: shows the owner, current members, and
 * pending invitations. Admins with `channels:manage` can add users directly as Channel admin, Editor,
 * or Moderator, change member roles, remove members, and cancel pending invitations.
 */
import Link from '@/components/AppLink';
import { useCallback, useId, useRef, useState } from 'react';
import {
  addChannelMember,
  cancelChannelTeamInvite,
  removeChannelMember,
  searchChannelTeamCandidates,
  updateChannelMemberRole,
} from '@/lib/api/content';
import type { AdminChannelTeamView, AdminUserSearchItem, ChannelMemberRole } from '@/lib/api/content-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { Chip, SectionCard, smallButtonClass } from '@/components/content/parts';
import { linkClass, primaryButtonClass } from '@/components/ui';
import { Select } from '@/components/select/Select';
import { Autocomplete, type AutocompleteSource } from '@/components/search/Autocomplete';
import type { AutocompleteItem } from '@/components/search/autocomplete-model';
import { transferItem, userName } from '@/components/content/transfer-model';
import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';

const ROLES: readonly ChannelMemberRole[] = ['admin', 'editor', 'moderator'];

interface Props {
  channelId: string;
  initial: AdminChannelTeamView | null;
  canManage: boolean;
}

export function ChannelTeamPanel({ channelId, initial, canManage }: Props) {
  const { t } = useLanguage();
  const ids = useId();
  const { run, busy, error, message, setError } = useContentAction();
  const [team, setTeam] = useState<AdminChannelTeamView | null>(initial);
  const [picked, setPicked] = useState<AdminUserSearchItem | null>(null);
  const [pickReset, setPickReset] = useState(0);
  const [role, setRole] = useState<ChannelMemberRole>('admin');
  const found = useRef(new Map<string, AdminUserSearchItem>());

  const excludeIds = team ? team.members.map((m) => m.userId) : [];

  const source = useCallback<AutocompleteSource>(
    async (q) => {
      const result = await searchChannelTeamCandidates(channelId, q, excludeIds);
      if (!result.ok) throw new Error(`Team candidate search failed (${result.status})`);
      for (const user of result.data.items) found.current.set(user.id, user);
      return { items: result.data.items.map((user): AutocompleteItem => transferItem(user, t)), next: null };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [channelId, excludeIds.join(','), t],
  );

  const roleLabel = (r: 'owner' | ChannelMemberRole) =>
    r === 'owner' ? t('channels.team.roles.owner') : t(`channels.team.roles.${r}` as 'channels.team.roles.admin');

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!picked) {
      setError(t('channels.team.pickFirst'));
      return;
    }
    const next = await run('add', () => addChannelMember(channelId, picked.id, role), { success: t('channels.team.added') });
    if (next) {
      setTeam(next);
      setPicked(null);
      setPickReset((n) => n + 1);
    }
  }

  async function onChangeRole(userId: string, nextRole: ChannelMemberRole) {
    const next = await run(`role-${userId}`, () => updateChannelMemberRole(channelId, userId, nextRole), { success: t('channels.team.roleUpdated') });
    if (next) setTeam(next);
  }

  async function onRemove(userId: string) {
    const next = await run(`remove-${userId}`, () => removeChannelMember(channelId, userId), { success: t('channels.team.removed') });
    if (next) setTeam(next);
  }

  async function onCancelInvite(inviteId: string) {
    const next = await run(`invite-${inviteId}`, () => cancelChannelTeamInvite(channelId, inviteId), { success: t('channels.team.inviteCancelled') });
    if (next) setTeam(next);
  }

  return (
    <SectionCard help="channels.team" title={t('channels.team.title')} id={`${ids}-team`} testId="channel-team-panel">
      <p className="text-sm text-fg-muted mb-3">{t('channels.team.hint')}</p>
      <ActionFeedback error={error} message={message} testId="channel-team-feedback" />

      {!team ? (
        <p className="text-sm text-fg-muted" data-testid="channel-team-unavailable">{t('channels.team.loadFailed')}</p>
      ) : (
        <div className="space-y-5">
          <ul className="divide-y divide-border" data-testid="channel-team-list">
            {team.members.map((m) => (
              <li key={m.userId} className="py-3 flex flex-wrap items-center justify-between gap-3" data-testid={`channel-team-member-${m.userId}`}>
                <div className="min-w-0">
                  <Link href={`/users/${encodeURIComponent(m.userId)}`} className={`${linkClass} font-medium break-words`} dir="auto">
                    {m.displayName || m.userId}
                  </Link>
                  {m.email ? <span className="block text-xs text-fg-muted" dir="ltr">{m.email}</span> : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {m.role === 'owner' || !canManage ? (
                    <Chip help="channels.team-role" tone={m.role === 'owner' ? 'info' : 'neutral'}>{roleLabel(m.role)}</Chip>
                  ) : (
                    <>
                      <Select
                        aria-label={t('channels.team.roleLabel')}
                        value={m.role}
                        disabled={!!busy}
                        onChange={(e) => void onChangeRole(m.userId, e.target.value as ChannelMemberRole)}
                        data-testid={`channel-team-role-${m.userId}`}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>{roleLabel(r)}</option>
                        ))}
                      </Select>
                      <ConfirmButton
                        label={t('channels.team.remove')}
                        title={t('channels.team.removeTitle')}
                        body={t('channels.team.removeBody', { name: m.displayName || m.userId })}
                        confirmLabel={t('channels.team.remove')}
                        danger
                        busy={busy === `remove-${m.userId}`}
                        disabled={!!busy}
                        testId={`channel-team-remove-${m.userId}`}
                        onConfirm={() => void onRemove(m.userId)}
                      />
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>

          {team.invites.length > 0 && (
            <div className="space-y-2" data-testid="channel-team-invites">
              <h3 className="text-sm font-medium text-fg">{t('channels.team.pendingInvites')}</h3>
              <ul className="divide-y divide-border rounded border border-border px-3">
                {team.invites.map((inv) => {
                  const who = inv.inviteeName || inv.inviteeEmail || inv.inviteeUserId || inv.id;
                  return (
                    <li key={inv.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                      <div className="min-w-0">
                        <span className="font-medium break-all" dir={inv.inviteeName ? 'auto' : 'ltr'}>{who}</span>
                        <span className="block text-xs text-fg-muted">
                          {roleLabel(inv.role)}<Sep /><LocalTime value={inv.expiresAt} />
                        </span>
                      </div>
                      {canManage && (
                        <button
                          type="button"
                          className={smallButtonClass}
                          disabled={!!busy}
                          onClick={() => void onCancelInvite(inv.id)}
                          data-testid={`channel-team-cancel-invite-${inv.id}`}
                        >
                          {t('channels.team.cancelInvite')}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {canManage && (
            <form onSubmit={onAdd} className="space-y-3 border-t border-border pt-4" data-testid="channel-team-add-form">
              <h3 className="text-sm font-medium text-fg">{t('channels.team.addTitle')}</h3>
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-start">
                <div className="min-w-0">
                  <Autocomplete
                    key={`pick-${pickReset}`}
                    kind="user"
                    mode="pick"
                    label={t('channels.team.userLabel')}
                    hint={t('channels.team.userHint')}
                    placeholder={t('channels.newOwnerPlaceholder')}
                    source={source}
                    showIds
                    allowIds={false}
                    chosen="card"
                    changeLabel={t('channels.pickerChange')}
                    showStatus
                    onChange={(id) => {
                      setPicked(id ? (found.current.get(id) ?? null) : null);
                      setError(null);
                    }}
                    disabled={!!busy}
                    testId="channel-team-user"
                  />
                  {picked ? (
                    <p className="mt-1 text-xs text-fg-muted">
                      {t('channels.team.selectedUser', { name: userName(picked) })}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={`${ids}-role`} className="text-sm text-fg-muted">{t('channels.team.roleLabel')}</label>
                  <Select
                    id={`${ids}-role`}
                    value={role}
                    disabled={!!busy}
                    onChange={(e) => setRole(e.target.value as ChannelMemberRole)}
                    data-testid="channel-team-add-role"
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>{roleLabel(r)}</option>
                    ))}
                  </Select>
                </div>
              </div>
              <button type="submit" className={primaryButtonClass} disabled={!!busy || !picked} data-testid="channel-team-add-submit">
                {busy === 'add' ? t('content.working') : t('channels.team.addButton')}
              </button>
            </form>
          )}
        </div>
      )}
    </SectionCard>
  );
}
