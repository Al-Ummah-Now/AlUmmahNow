/**
 * Who may still open a paused brand's site (wiki AUN-TENANTS 4): nobody. Its visitors get the "back soon" page.
 * worker.ts is the same file in web and admin-web; admin-web's copy of this module opens its admin to platform admins.
 */
import type { TenancyOptions } from '@al-ummah/tenancy/worker';

export const pausedAccess: TenancyOptions['pausedAccess'] = undefined;
