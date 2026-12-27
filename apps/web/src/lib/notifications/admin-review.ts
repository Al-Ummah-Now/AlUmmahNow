import { brandOrigin, tenantForHost, type TenantEnvironment } from '@al-ummah/tenancy';
import { isValidContentId } from '@/lib/embed/params';

const REVIEW = /^(?:\/(?:en|ar))?\/moderation\/review\/([^/]+)\/?$/;

/**
 * The admin site's page for a held item, for /moderation/review/{id} opened on this site; null for any other
 * path. "Video to review" (reviewNeeded) is sent to reviewers with that path. It stays a path, because every
 * app, the bell and the push worker open only paths on this site, so this site sends it on: the same link then
 * works in the released apps and in the notifications already stored. The admin site is the one of the brand
 * and environment this host serves; a host that is nobody's (a local run) has none.
 */
export function adminReviewUrl(pathname: string, host: string | null | undefined): string | null {
  const id = REVIEW.exec(pathname)?.[1];
  if (!isValidContentId(id)) return null;
  const name = host?.toLowerCase().split(':')[0] ?? '';
  const brand = tenantForHost(name)?.brand;
  const env = (['production', 'stage', 'qa'] as const satisfies readonly TenantEnvironment[]).find((e) => brand?.domains[e].web === name);
  const origin = brand && env ? brandOrigin(brand, 'admin', env) : null;
  return origin ? `${origin}/moderation/review/${id}` : null;
}

/** Whether a notification's link leaves this site (above): the browser opens it itself, as the router can't follow. */
export const leavesSite = (href: string): boolean => REVIEW.test(href);
