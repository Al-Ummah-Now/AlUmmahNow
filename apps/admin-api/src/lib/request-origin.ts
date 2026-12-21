/**
 * The origin of an admin-api request (shared-types request-origin.ts): the native Admin app says
 * so in X-AUN-Client; admin-web calls on behalf of an admin's browser and forwards its hints
 * (X-Client-User-Agent, X-Client-Mobile, X-Client-Country), which win over admin-web's own server
 * request. Only authenticated staff reach admin-api, so a forged hint can only mislabel one's own
 * actions. No IP, UA text or URL is kept.
 */
import { auditViaOf, requestOriginFor, type RequestOrigin } from '@al-ummah/shared-types';
import { currentRequestOrigin } from '@al-ummah/shared-types/error-trail';
import { browserOrigin } from '../endpoints/errors/ErrorsIngest';
import { ownHostsOfEnv } from '@al-ummah/tenancy';

export function adminRequestOrigin(request: Request, env: object): RequestOrigin | undefined {
  const h = request.headers;
  if (h.get('X-Client-User-Agent') && !h.get('X-API-Key')) {
    const viaAdminWeb = browserOrigin((name) => (name === 'X-Report-App' ? 'admin-web' : h.get(name) ?? undefined), env);
    if (viaAdminWeb) {
      // admin-web's page path is not where the admin started; leave it out
      const { entry: _entry, ...origin } = viaAdminWeb;
      return origin as RequestOrigin;
    }
  }
  return requestOriginFor('admin-api', request, env as never, ownHostsOfEnv(env));
}

/**
 * The acting request's origin for an audit row's `origin` column (admin-api migration 0041):
 * surface, app, version, device and country, and for an agent's call how it was made (#2411):
 * clientId, clientName, agentName and agentReported, cleaned and bounded (shared-types
 * auditViaOf), shown as "via …" (auditViaLabel). Null outside a request (crons, queue jobs that
 * carry none).
 */
export function auditOriginJson(): string | null {
  const o = currentRequestOrigin();
  if (!o) return null;
  const kept = Object.fromEntries(Object.entries({ surface: o.surface, app: o.app, appVersion: o.appVersion, device: o.device, country: o.country }).filter(([, v]) => v));
  return JSON.stringify({ ...kept, ...auditViaOf(o) });
}
