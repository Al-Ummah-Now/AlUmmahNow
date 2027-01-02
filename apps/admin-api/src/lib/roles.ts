/**
 * Role helpers for the admin API.
 *
 * The auth server puts RBAC role display names in the token ("Super Admin",
 * "Admin", "Moderator"). Everything in this service compares against
 * snake_case ids, so roles are normalized once when the token is read.
 *
 * Role names are read by the shared helper (packages/shared-types roles.ts).
 */
import { STAFF_ROLE_IDS, normalizeRole, normalizeRoles } from '@al-ummah/shared-types';

export const ADMIN_ROLE_IDS = ['super_admin', 'admin'] as const;
export const MODERATOR_ROLE_IDS = [...ADMIN_ROLE_IDS, 'moderator'] as const;

// One reading of role names for every app (packages/shared-types roles.ts)
export { normalizeRole, normalizeRoles };

/** True for super admins and admins (not moderators). */
export function hasAdminRole(roles: readonly string[] | undefined): boolean {
  const normalized = normalizeRoles(roles ?? []);
  return ADMIN_ROLE_IDS.some((role) => normalized.includes(role));
}

/** True for anyone allowed into the admin API: super admins, admins and moderators. */
export function hasModeratorRole(roles: readonly string[] | undefined): boolean {
  const normalized = normalizeRoles(roles ?? []);
  return MODERATOR_ROLE_IDS.some((role) => normalized.includes(role));
}

/**
 * Permissions of the videos admin (this service), granted per role. The auth
 * server only names the roles; what a role may do here is decided here.
 */
export const PERMISSIONS = {
  /** Read the Contact us inbox. */
  'contact:read': ADMIN_ROLE_IDS,
  /** Change status and assignee, add notes, reply to and delete contact messages. */
  'contact:manage': ADMIN_ROLE_IDS,
  /** Newsletter: subscribers (list, erase) and issues (write, send). */
  'newsletter:manage': ADMIN_ROLE_IDS,
  /** Upload processing health: sync from Bunny, retry processing, mark failed. */
  'videos:processing': ADMIN_ROLE_IDS,
  /** See the moderation requests sent to auth and their status. */
  'auth_requests:read': MODERATOR_ROLE_IDS,
  /** Send a moderation request to auth (suspend/delete the auth identity, …), retry it, answer auth. */
  'auth_requests:send': ADMIN_ROLE_IDS,
  /** Read the Errors page (error groups, samples, timeline). */
  'errors:read': ADMIN_ROLE_IDS,
  /** Acknowledge, resolve, ignore, assign and annotate error groups. */
  'errors:manage': ADMIN_ROLE_IDS,
  /** Stale uploads: list abandoned upload placeholders and Bunny orphans; Delete now, Keep, Retry, reaper mode. */
  'videos:uploads': ADMIN_ROLE_IDS,
  /** Short/video formats: run the backfill, list unclassifiable videos, set a video's format. */
  'videos:format': ADMIN_ROLE_IDS,
  /** Translate button and "Translate missing" on staff-set en/ar fields (POST /api/translate/fields; audited, capped per day). */
  'content:translate': ADMIN_ROLE_IDS,
  /** Video categories (Videos admin › Categories): add, rename, reorder, retire and restore. Reading them needs any admin role. */
  'videos:categories': ADMIN_ROLE_IDS,
  /** Translations page: read the site's text and its versions. */
  'translations:read': MODERATOR_ROLE_IDS,
  /** Translations page: change the site's text (audited with the old and the new text). */
  'translations:manage': ADMIN_ROLE_IDS,
  /** Discovery (Videos admin › Discovery, wiki E07): pin and exclude in the ranked lists, order the home rails, rank now. Reading needs any admin role. */
  'discovery:manage': ADMIN_ROLE_IDS,
  /** Delivery comparison (epic #687): the Bunny/R2 switch, transcode jobs and retry, QoE and cost. */
  'media:manage': ADMIN_ROLE_IDS,
  /** See the max concurrent R2 transcodes and the live transcode figures (Delivery); changing them needs media:manage. */
  'media:read': MODERATOR_ROLE_IDS,
  /** Platform settings: change what opening the notification menu does (and other site-wide behaviour). */
  'settings:manage': ADMIN_ROLE_IDS,
  /** Brand settings (wiki AUN-TENANTS §4): the brand's name, pictures, mail sender and legal links. Reading them needs settings:manage. */
  'brand:manage': ['super_admin'],
  'sources:manage': ['super_admin'],
  /** App versions (wiki AUN-APP-UPDATES §4.2, issue #1434): the minimum version, notes overrides and forced-screen message, and marking TestFlight/Amazon uploads available. Reading them needs settings:manage. */
  'app_versions:manage': ['super_admin'],
  /** Operations page (docs/admin/LIVE_OPS.md): platform usage, latency, backlog and estimated cost. */
  'ops:read': ADMIN_ROLE_IDS,
  /** Help status (wiki AUN-ADMIN-HELP AH-22): "Sync now" copies the admin guide from the wiki. Reading the guide needs any admin role. */
  'help:sync': ADMIN_ROLE_IDS,
  /** Change the Operations alert thresholds. */
  'ops:manage': ['super_admin'],
  /** Platform settings → Credentials: replace and test platform credentials (the Cloudflare media token, …). Write only; audited. */
  'credentials:manage': ['super_admin'],
  /** Status page (docs/status-page/README.md): see checks and incidents; post, update, resolve and delete incidents and maintenance. */
  'status:manage': ADMIN_ROLE_IDS,
  /** The video review queue (docs/specs/VIDEO-REVIEW.md §6): open, claim and decide a review (shared-types isReviewer). */
  'review:decide': STAFF_ROLE_IDS,
  /** Escalated reviews and the ones that show a minor (shared-types isSeniorReviewer; an admin is not one). */
  'review:escalated': ['super_admin', 'senior_reviewer'],
  /** Review alerts (wiki AUN-ADMIN-NATIVE): change the on-call rota, escalation times and owners. Reading them and the timings needs any admin role. */
  'review_alerts:manage': ADMIN_ROLE_IDS,
  /** Staff push devices: list a staff member's devices and sign one out (lost device). */
  'staff_devices:manage': ADMIN_ROLE_IDS,
  /** Audit log page (/audit): every admin action across the videos admin, filtered by person, item, area, action and date. */
  'audit:read': ADMIN_ROLE_IDS,
  /** Settings › Emails: edit, restore and test-send the system emails (the creator invite today). */
  'emails:manage': ADMIN_ROLE_IDS,
  /** Admin Tools (wiki TOOLS-ADMIN): bulk import into any channel without tier quotas or upload limits; every request audited. */
  'imports:manage': ADMIN_ROLE_IDS,
  /** Features page (wiki AUN-FEATURES §4): see every feature switch, its state and history. */
  'features:read': MODERATOR_ROLE_IDS,
  /** Features page: turn a feature on or off (the super-admin-only switches also need super admin). */
  'features:manage': ADMIN_ROLE_IDS,
  /** Admin Tools: add, change and remove a channel's social import sources and their sync schedule. */
  'import_sources:manage': ['super_admin'],
  /** Ads (wiki AUN-ADS): see sponsors, campaigns, results and history. */
  'ads:read': ADMIN_ROLE_IDS,
  /** Ads: create, edit, send for approval, stop, and approve another person's. */
  'ads:manage': ADMIN_ROLE_IDS,
} as const satisfies Record<string, readonly string[]>;

export type Permission = keyof typeof PERMISSIONS;

/** True when any of the roles grants the permission. */
export function hasPermission(roles: readonly string[] | undefined, permission: Permission): boolean {
  const granted: readonly string[] = PERMISSIONS[permission];
  return normalizeRoles(roles ?? []).some((role) => granted.includes(role));
}

/** Every permission the roles grant (sorted), for clients that hide what they cannot do. */
export function permissionsFor(roles: readonly string[] | undefined): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((p) => hasPermission(roles, p)).sort();
}

/** Sending a moderation request to auth: the auth_requests:send permission (admins and super admins). */
export function canRequestAuthAction(roles: readonly string[] | undefined): boolean {
  return hasPermission(roles, 'auth_requests:send');
}
