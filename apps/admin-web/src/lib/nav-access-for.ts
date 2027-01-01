/**
 * What an admin may open, from their role (src/lib/roles.ts): the sidebar, the tab bars, ⌘K and the area pages all
 * decide from this one NavAccess (components/shell/nav-model.ts), so a tab is hidden and refused by the same rule.
 */
import type { NavAccess } from '@/components/shell/nav-model';
import {
  canManageAds,
  canManageEmails,
  canManageImports,
  canManageMedia,
  canManagePlatformSettings,
  canManageVideosUsers,
  canReadAudit,
  canReadBilling,
  canReadErrors,
  canReadInvites,
  canReadMedia,
  canReadOps,
  canUseContactInbox,
  canUseProcessing,
  canUseStaleUploads,
  isReviewOnly,
  isSuperAdmin,
} from '@/lib/roles';

export function navAccessFor(role: string | undefined): NavAccess {
  return {
    contact: canUseContactInbox(role),
    processing: canUseProcessing(role),
    errors: canReadErrors(role),
    manageUsers: canManageVideosUsers(role),
    invites: canReadInvites(role),
    staleUploads: canUseStaleUploads(role),
    audit: canReadAudit(role),
    media: canManageMedia(role),
    mediaRead: canReadMedia(role),
    ops: canReadOps(role),
    billing: canReadBilling(role),
    reviewOnly: isReviewOnly(role),
    superAdmin: isSuperAdmin(role),
    settings: canManagePlatformSettings(role),
    emails: canManageEmails(role),
    imports: canManageImports(role),
    ads: canManageAds(role),
  };
}
