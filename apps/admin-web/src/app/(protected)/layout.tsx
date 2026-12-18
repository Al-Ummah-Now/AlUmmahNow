import { AdminVersionUpdate } from '@/components/AdminVersionUpdate';
import { requireAdminRole } from '@/lib/auth';
import { cookies, headers } from 'next/headers';
import { AdminShell } from '@/components/shell/AdminShell';
import { NAV_COOKIE } from '@/components/shell/nav-model';
import { getContactCounts, getErrorCounts } from '@/lib/api/admin';
import { getUser } from '@/lib/api/content';
import { pendingTierRequestCount } from '@/lib/api/tier-requests';
import { workflowsWaitingCount } from '@/lib/api/workflows';
import { canManagePlatformSettings, canReadErrors, canUseContactInbox, isReviewOnly } from '@/lib/roles';
import { navAccessFor } from '@/lib/nav-access-for';
import { ErrorReportingIdentity } from '@/lib/errors/ErrorReportingProvider';
import { errorsBadgeCount } from './errors/filters';
import { logger } from '@/lib/logger';
import { UndoToastProvider } from '@/components/undo/UndoToast';
import { PasskeyGraceBanner } from '@/components/PasskeyGraceBanner';
import { adminSetupUrl } from '@/lib/passkeys';
import { PATH_HEADER } from '@/lib/login-flow';
import { I18nDefaults } from '@/i18n/I18nProvider';
import { retentionParams } from '@/lib/retention-params';

export const dynamic = 'force-dynamic';

export default async function ProtectedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Verify authentication and admin role (redirects if not authorized)
  const session = await requireAdminRole();

  // Tier requests nav badge: pending requests (every admin role sees the queue). Started first so it
  // runs alongside the reads below; a failure only hides the badge.
  const tierRequestsPending = isReviewOnly(session.user.role)
    ? Promise.resolve(null)
    : pendingTierRequestCount().catch((e: unknown) => {
        logger.warn('[layout] Tier request count unavailable', { error: e instanceof Error ? e.message : String(e) });
        return null;
      });

  // Platform settings → Retention: `{restoreDays}` / `{errorDays}` in the copy below (defaults on failure)
  const retention = retentionParams();

  // Approvals nav badge: change requests waiting for this admin (wiki AUN-WORKFLOWS); a failure only hides it
  const approvalsWaiting = isReviewOnly(session.user.role)
    ? Promise.resolve(null)
    : workflowsWaitingCount().catch((e: unknown) => {
        logger.warn('[layout] Approvals count unavailable', { error: e instanceof Error ? e.message : String(e) });
        return null;
      });

  // Contact messages nav item and its unread badge (admins and super admins only)
  let contactNew: number | null = null;
  if (canUseContactInbox(session.user.role)) {
    contactNew = 0;
    try {
      const counts = await getContactCounts();
      // Unread messages (spam never counts); reading one clears it from the badge
      contactNew = counts.unread;
    } catch (e) {
      logger.warn('[layout] Contact counts unavailable', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // Errors nav item: new groups plus open needs-action items (errors:read)
  let errorsBadge: number | null = null;
  if (canReadErrors(session.user.role)) {
    errorsBadge = 0;
    try {
      errorsBadge = errorsBadgeCount(await getErrorCounts());
    } catch (e) {
      logger.warn('[layout] Error counts unavailable', { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // The account menu names the admin by the platform rule (display name, else first + last; the
  // email only without either): their videos profile through admin-api. Never holds up the page.
  let userName: string | undefined;
  try {
    userName = (await getUser(session.user.id)).displayName || undefined;
  } catch (e) {
    logger.debug('[layout] Profile name unavailable', { error: e instanceof Error ? e.message : String(e) });
  }

  const role = session.user.role;
  const navCookie = (await cookies()).get(NAV_COOKIE)?.value;

  // Staff passkeys, grace period: "Add a passkey by <date>" above every page (lib/passkeys.ts)
  let graceBanner: React.ReactNode = null;
  if (session.passkey.state === 'grace') {
    const h = await headers();
    const host = h.get('host') ?? 'localhost';
    const origin = `${host.includes('localhost') ? 'http' : 'https'}://${host}`;
    const setupUrl = process.env.Issuer ? adminSetupUrl(process.env.Issuer, origin, h.get(PATH_HEADER)) : null;
    graceBanner = <PasskeyGraceBanner deadline={session.passkey.deadline} setupUrl={setupUrl} />;
  }

  return (
    <I18nDefaults defaults={await retention}>
    <UndoToastProvider>
      <ErrorReportingIdentity userId={session.user.id} />
      <AdminShell
        userEmail={session.user.email}
        userName={userName}
        userRoles={session.user.role ? [session.user.role] : []}
        authIssuer={process.env.Issuer}
        environment={process.env.NEXTJS_ENV}
        initialRail={navCookie === 'rail'}
        // The role's access, with Contact and Errors only when their counts could be asked for (as before)
        access={{ ...navAccessFor(role), contact: contactNew !== null, errors: errorsBadge !== null }}
        badges={{ contact: contactNew, errors: errorsBadge, tierRequests: await tierRequestsPending, approvals: await approvalsWaiting }}
      >
        {graceBanner}
        <AdminVersionUpdate stage={process.env.NEXTJS_ENV === 'stage'} showNotes={canManagePlatformSettings(role)} />
        {children}
      </AdminShell>
    </UndoToastProvider>
    </I18nDefaults>
  );
}
