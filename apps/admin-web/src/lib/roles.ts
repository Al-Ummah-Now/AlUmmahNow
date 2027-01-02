import { normalizeRole as sharedNormalizeRole } from '@al-ummah/shared-types';

/**
 * System role names that are protected from modification/deletion
 * These roles are provided by the auth server
 */
export const SYSTEM_ROLES = [
  'super_admin',
  'admin',
  'moderator',
  'user'
] as const;

export type SystemRole = typeof SYSTEM_ROLES[number];

/**
 * Roles that have admin access
 */
export const ADMIN_ROLES: SystemRole[] = ['super_admin', 'admin', 'moderator'];

/**
 * Video review roles (wiki AUN-VIDEO-REVIEW, VR7). They sign in to a review-only shell: Moderation →
 * Videos in review and its settings (read-only). admin-api lets them reach /api/review/* only.
 * Highest first: a senior reviewer also decides escalations and appeals.
 */
export const REVIEWER_ROLES = ['senior_reviewer', 'content_reviewer'] as const;
export type ReviewerRole = typeof REVIEWER_ROLES[number];

/** A role that opens admin-web: a full admin role or a review-only one. */
export type PanelRole = SystemRole | ReviewerRole;

/** The only pages a review-only account opens (and everything below them). */
export const REVIEW_ONLY_HOME = '/moderation/review';

/**
 * Normalize a role name from the auth server to the internal form.
 * The auth server emits RBAC role display names ("Super Admin", "Admin",
 * "Moderator"); internally we use snake_case ids ("super_admin", ...).
 */
export function normalizeRole(role?: string): string {
  return sharedNormalizeRole(role);
}

/**
 * Check if a role has admin access
 */
export function hasAdminAccess(role?: string): boolean {
  return ADMIN_ROLES.includes(normalizeRole(role) as SystemRole);
}

/**
 * Pick the highest-privilege role that opens admin-web from the auth server's role list
 * (display names or ids): any admin role outranks the review roles. Returns undefined when the
 * user has none.
 */
export function highestAdminRole(roles?: readonly string[]): PanelRole | undefined {
  const normalized = (roles ?? []).map((r) => normalizeRole(r));
  return ADMIN_ROLES.find((role) => normalized.includes(role)) ?? REVIEWER_ROLES.find((role) => normalized.includes(role));
}

/** Signs in to admin-web at all: an admin role or a review role. */
export function hasPanelAccess(role?: string): boolean {
  return hasAdminAccess(role) || isReviewOnly(role);
}

/** A content or senior reviewer with no admin role: the review-only shell. */
export function isReviewOnly(role?: string): boolean {
  return (REVIEWER_ROLES as readonly string[]).includes(normalizeRole(role));
}

/**
 * Where a review-only account goes instead of `path`, or null when it may open it. The landing
 * pages (/, /dashboard) go to the review queue; every other page outside it is access-denied.
 */
export function reviewOnlyRedirect(path: string | null | undefined): string | null {
  const pathname = (path ?? '/').split(/[?#]/)[0] || '/';
  if (pathname === REVIEW_ONLY_HOME || pathname.startsWith(`${REVIEW_ONLY_HOME}/`)) return null;
  if (pathname === '/' || pathname === '/dashboard') return REVIEW_ONLY_HOME;
  return '/access-denied';
}

/** Review settings: mirrors admin-api's PUT /api/review/settings (admins and super admins). */
export function canManageReviewSettings(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Check if a role is super admin
 */
export function isSuperAdmin(role?: string): boolean {
  return normalizeRole(role) === "super_admin";
}

/**
 * Check if a role can perform moderation actions
 */
export function canModerate(role?: string): boolean {
  return ADMIN_ROLES.includes(normalizeRole(role) as SystemRole);
}

/**
 * Contact us inbox: mirrors admin-api PERMISSIONS (contact:read and
 * contact:manage are granted to admins and super admins, not moderators).
 * admin-api enforces it; this only hides what the user cannot open.
 */
export function canUseContactInbox(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Newsletter (subscribers and issues): mirrors admin-api PERMISSIONS (newsletter:manage is granted
 * to admins and super admins). admin-api enforces it; this only hides what the user cannot open.
 */
export function canManageNewsletter(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Upload processing health and the "Uploads & processing" section of the
 * Errors page: mirrors admin-api PERMISSIONS
 * (videos:processing is granted to admins and super admins, not moderators).
 */
export function canUseProcessing(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Delivery comparison (Bunny vs R2, epic #687): mirrors admin-api PERMISSIONS
 * (media:manage is granted to admins and super admins, not moderators).
 * admin-api enforces it; this only hides what the user cannot open.
 */
/** imports:manage in admin-api: the Imports view (Admin Tools batches and files) and the Tools app itself. */
export function canManageImports(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/** ads:read and ads:manage in admin-api (the same roles): our own ads. */
export function canManageAds(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/** emails:manage in admin-api: Settings › Emails (edit, restore and test-send system emails). */
export function canManageEmails(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/** settings:manage in admin-api: change platform settings (Platform settings page). */
export function canManagePlatformSettings(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/** media:read: every admin role sees the live transcodes and the max concurrent transcodes (Delivery). */
export function canReadMedia(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin' || r === 'moderator';
}

export function canManageMedia(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Operations page (platform analytics, docs/admin/LIVE_OPS.md): mirrors admin-api
 * PERMISSIONS (ops:read is granted to admins and super admins, not moderators).
 * admin-api enforces it; this only hides what the user cannot open.
 */
export function canReadOps(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Videos users tools (Restore legacy profile fields): mirrors the users:manage
 * content permission (shared-types ROLE_CONTENT_PERMISSIONS: admins and super
 * admins). admin-api enforces it; this only hides what the user cannot use.
 */
export function canManageVideosUsers(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Invites list (/users/invites): reads are open to every admin role (admins and
 * super admins also create and manage invites with users:manage).
 */
export function canReadInvites(role?: string): boolean {
  return hasAdminAccess(role);
}

/**
 * Stale uploads: mirrors admin-api PERMISSIONS (videos:uploads is granted to
 * admins and super admins, not moderators). admin-api enforces it; this only
 * hides what the user cannot open.
 */
/** Audit log page (/audit; admin-api audit:read): admins and super admins. */
export function canReadAudit(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

export function canUseStaleUploads(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Errors page: mirrors admin-api PERMISSIONS (errors:read and errors:manage
 * are granted to admins and super admins, apps/admin-api/src/lib/roles.ts).
 * admin-api enforces it; this only hides what the user cannot open or do.
 */
export function canReadErrors(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

export function canManageErrors(role?: string): boolean {
  return canReadErrors(role);
}

/**
 * Creator tiers: assigning tiers and editing their limits mirrors the
 * creators:manage content permission (admins and super admins). Moderators
 * see the Creators page read-only.
 */
export function canManageCreators(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Live streaming: changing provider routing, overrides and moves, and ending
 * a stuck session mirror the live:manage content permission (admins and super
 * admins). Moderators see the page read-only.
 */
export function canManageLive(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

/**
 * Payments (wiki AUN-SUBS): mirrors the billing content permissions in
 * shared-types ROLE_CONTENT_PERMISSIONS. Admins and super admins read the
 * Payments page and manage prices, tax, cancels and comps (billing:read,
 * billing:manage); provider settings and credentials (billing:providers) and
 * refunds (billing:refund) are super admin only. admin-api enforces every
 * one; these only hide what the user cannot open or do.
 */
export function canReadBilling(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}

export function canManageBilling(role?: string): boolean {
  return canReadBilling(role);
}

export function canManageProviders(role?: string): boolean {
  return isSuperAdmin(role);
}

export function canRefund(role?: string): boolean {
  return isSuperAdmin(role);
}

/** Change the site's text: mirrors admin-api's translations:manage (admins and super admins). Others see the page without the editor. */
export function canManageTranslations(role?: string): boolean {
  const r = normalizeRole(role);
  return r === 'admin' || r === 'super_admin';
}
