import type { UserDetailView } from '@/lib/api/content-types';
import type { Translator } from '@/i18n/translate';
import { adminUserName } from '@/lib/user-name';
import { Chip } from '@/components/content/parts';
import { InviteStatusChip } from '@/components/invites/InviteStatusChip';
import { UserAvatar } from '@/components/users/UserAvatar';
import { fillNodes } from '@/components/audit/fill';

/** User detail page header: avatar (or accessible initials), resolved name, email info, and status chips. */
export function UserDetailHeader({ user: u, t }: { user: UserDetailView; t: Translator }) {
  const name = adminUserName(u, t('auditLog.unknownUser'));
  return (
    <div className="mb-6 flex flex-col sm:flex-row sm:items-center gap-4">
      <UserAvatar
        src={u.avatarUrl}
        name={name}
        initialsName={adminUserName(u)}
        label={t('users.avatarLabel', { name })}
        size="lg"
        testId="user-avatar-fallback"
      />
      <div className="min-w-0 flex-1">
        <h1 className="own-dir text-2xl sm:text-3xl font-bold text-fg break-words" dir="auto" data-testid="user-name">{name}</h1>
        <p className="text-sm text-fg-muted flex flex-wrap gap-x-3">
          {/* No @handle under a person: handles belong to channels (owner rule) */}
          {u.email && <span dir="ltr" data-testid="user-email" data-source={u.emailSource}>{u.email}</span>}
          {u.emailSource === 'none' && <span data-testid="user-no-account">{t('users.noAccount')}</span>}
          {u.emailSource === 'unavailable' && <span data-testid="user-email-unavailable">{t('users.emailUnavailable')}</span>}
          {u.profileEmail && <span data-testid="user-profile-email">{fillNodes(t('users.profileEmail'), { email: <bdi dir="ltr">{u.profileEmail}</bdi> })}</span>}
        </p>
      </div>
      <div className="flex flex-wrap gap-1">
        {u.isBanned && <Chip help="users.banned" tone="bad" large testId="user-banned">{t('users.banned')}</Chip>}
        {u.profileDeleted && <Chip help="users.profile-deleted" tone="neutral" large>{t('users.profileDeleted')}</Chip>}
        {u.invite && u.invite.status !== 'active' && <InviteStatusChip status={u.invite.status} t={t} large />}
      </div>
    </div>
  );
}
