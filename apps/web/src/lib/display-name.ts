import { resolveDisplayName, type NameFields } from '@al-ummah/shared-types';
import { identityName } from '@/lib/navigation/identity-name';

/**
 * The name to show for a user (owner rule 2026-11-12: "display name should be
 * the first and last as a fallback"): resolveDisplayName from shared-types
 * (display name in `lang`, plain display name, first + last; users have no
 * handle, channels do), then
 * the API's resolvedDisplayName (public profiles carry no first/last names),
 * then `email` as the last resort. '' when there is nothing.
 */
export function userDisplayName(
  profile: (NameFields & { resolvedDisplayName?: string | null }) | null | undefined,
  lang?: string,
  email?: string | null,
): string {
  return resolveDisplayName(profile, lang)
    || (typeof profile?.resolvedDisplayName === 'string' ? profile.resolvedDisplayName.trim() : '')
    || (typeof email === 'string' ? email.trim() : '');
}

/**
 * The signed-in person's name, the same everywhere their own identity shows (the account settings
 * header, the profile editor, its letter avatar): the profile's name (userDisplayName), else the
 * session's name while the profile loads (skipped when it is only the email standing in for one,
 * see identityName), else the email.
 */
export function signedInDisplayName(
  profile: (NameFields & { resolvedDisplayName?: string | null }) | null | undefined,
  account: { displayName?: string | null; name?: string | null; email?: string | null } | null | undefined,
  lang?: string,
): string {
  return userDisplayName(profile, lang)
    || identityName([account?.displayName, account?.name], account?.email)
    || (typeof account?.email === 'string' ? account.email.trim() : '');
}
