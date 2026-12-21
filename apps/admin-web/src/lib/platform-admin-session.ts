/**
 * Whether a request may still open a paused brand's admin site (wiki AUN-TENANTS 4): its session's access
 * token verifies, isn't revoked, and names a platform admin. Anyone else gets the brand's "back soon" page.
 */
import { isPlatformAdmin } from '@al-ummah/shared-types';
import type { VerifyToken } from './verified-refresh';
import { readSession } from './session-cookie';

function cookiesOf(request: Request): { get(name: string): { value: string } | undefined } {
  const jar = new Map<string, string>();
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) jar.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return { get: (name) => (jar.has(name) ? { value: jar.get(name)! } : undefined) };
}

export async function platformAdminSession(
  request: Request,
  { verify, isRevoked }: { verify: VerifyToken; isRevoked: (accessToken: string) => Promise<boolean> },
): Promise<boolean> {
  const session = readSession(cookiesOf(request));
  if (!session) return false;
  const verified = await verify(session.tokens.accessToken);
  if (verified.err || !verified.subject) return false;
  return isPlatformAdmin(verified.subject.properties.roles) && !(await isRevoked(session.tokens.accessToken));
}
