/**
 * /api/widgets — the desktop widgets of Admin Tools (lib/widgets.ts). Behind authMiddleware + adminMiddleware +
 * passkeyMiddleware (src/index.ts). Each section has the rule of the page it comes from: users and site visits every admin
 * and moderator, costs `ops:read`; one the admin may not see is `{ state: "forbidden" }`, not an error of the whole answer.
 *
 *   GET /summary                        { users, costs, visits }: counts and amounts only, kept for 10 minutes
 *   GET /summary?users=30&live=1&…      only the sections named, each in full, with its days (7, 30 or 90) where it has
 *                                       any and `keepS`, the seconds before asking again can bring anything new
 *                                       (lib/widgets-board.ts)
 */
import { Hono, type Context } from 'hono';
import { apiError } from '../lib/api-error';
import { hasAdminRole, hasModeratorRole, hasPermission, normalizeRoles } from '../lib/roles';
import { widgetSummary, type WidgetsEnv } from '../lib/widgets';
import { askedOf, widgetBoard } from '../lib/widgets-board';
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
  const asked = askedOf(c.req.query());
  if (typeof asked === 'string') return apiError(c, 400, 'invalid_request', { error: asked });
  const env = c.env as unknown as WidgetsEnv;
  const request = {
    actorId: auth?.userId ?? 'unknown',
    // tenant-safe cache: lib/widgets.ts wraps every key in tenantCacheKey
    cache: (globalThis as { caches?: { default?: Cache } }).caches?.default,
    defer: deferOf(c),
  };
  const result = asked
    ? await widgetBoard(env, { ...request, roles, asked })
    : await widgetSummary(env, { ...request, may: { users: staff, costs: hasPermission(roles, 'ops:read'), visits: staff } });
  return c.json({ success: true, result });
});

export default app;
