/**
 * /api/widgets — the desktop widgets of Admin Tools (lib/widgets.ts). Behind authMiddleware + adminMiddleware +
 * passkeyMiddleware (src/index.ts). Each section has the rule of the page it comes from: users and site visits every admin
 * and moderator, costs `ops:read`; one the admin may not see is `{ state: "forbidden" }`, not an error of the whole answer.
 *
 *   GET /summary   { users, costs, visits }: counts and amounts only, kept for 10 minutes
 */
import { Hono, type Context } from 'hono';
import { hasAdminRole, hasModeratorRole, hasPermission, normalizeRoles } from '../lib/roles';
import { widgetSummary, type WidgetsEnv } from '../lib/widgets';
import type { AdminBindings, AuthContext } from '../base/types';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };

const app = new Hono<Env>();

const deferOf = (c: Context<Env>) => (work: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // Outside a request (tests): the work still runs
  }
};

app.get('/summary', async (c) => {
  const auth = c.get('auth');
  const roles = normalizeRoles(auth?.roles);
  const staff = hasAdminRole(roles) || hasModeratorRole(roles);
  c.header('Cache-Control', 'private, no-store');
  const result = await widgetSummary(c.env as unknown as WidgetsEnv, {
    actorId: auth?.userId ?? 'unknown',
    may: { users: staff, costs: hasPermission(roles, 'ops:read'), visits: staff },
    // tenant-safe cache: lib/widgets.ts wraps every key in tenantCacheKey
    cache: (globalThis as { caches?: { default?: Cache } }).caches?.default,
    defer: deferOf(c),
  });
  return c.json({ success: true, result });
});

export default app;
