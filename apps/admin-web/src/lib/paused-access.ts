/** worker.ts (the same file in web and admin-web): a paused brand's admin site stays open to platform admins (wiki AUN-TENANTS 4). */
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import type { TenancyOptions } from '@al-ummah/tenancy/worker';
import { adminAuth } from './auth-client';
import { logger } from './logger-server';
import { platformAdminSession } from './platform-admin-session';
import { isAdminTokenRevoked } from './token-revocation';
import type { VerifyToken } from './verified-refresh';

/** One auth client per brand per isolate, as the middleware keeps (it caches the keys). */
const verifier = perTenant<VerifyToken | null>(() => null);

/** For worker.ts: the admin site of a paused brand stays open to platform admins. */
export const pausedAccess: TenancyOptions['pausedAccess'] = (request) =>
  platformAdminSession(request, {
    verify: (accessToken) => (verifier.value ??= adminAuth((message, fields) => logger.warn(message, fields)).verifyAccessToken)(accessToken),
    isRevoked: (accessToken) => isAdminTokenRevoked(accessToken),
  });
