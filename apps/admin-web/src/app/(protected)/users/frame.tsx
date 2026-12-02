import Link from '@/components/AppLink';
import { PageTabs } from '@/components/PageTabs';
import { PageHeader } from '@/components/content/parts';
import { primaryButtonClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';

interface UsersFrameProps {
  t: Translator;
  locale: Locale;
  canManageUsers: boolean;
  total?: number;
  deletedKind?: string;
  inviteButtonTestId?: string;
  children: React.ReactNode;
}

/**
 * Shared header and Users / Invites tab bar for the Users area (/users and /users/invites).
 * User detail (/users/[id]) and the new-invite form (/users/invites/new) keep their own
 * BackLink and single h1 outside this frame.
 */
export function UsersFrame({
  t,
  locale,
  canManageUsers,
  total,
  deletedKind,
  inviteButtonTestId = 'users-invite-new',
  children,
}: UsersFrameProps) {
  return (
    <div>
      <div className="[&>div]:mb-4">
        <PageHeader locale={locale} deletedKind={deletedKind} title={t('users.title')} subtitle={t('users.subtitle')} total={total} t={t}>
          {canManageUsers && (
            <Link href="/users/invites/new" className={primaryButtonClass} data-testid={inviteButtonTestId}>
              {t('invites.inviteButton')}
            </Link>
          )}
        </PageHeader>
      </div>
      <PageTabs area="/users" label="subPages.users.label" />
      {children}
    </div>
  );
}
