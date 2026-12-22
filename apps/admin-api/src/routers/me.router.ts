/**
 * GET /api/me — who is signed in to the native Admin app: { userId, displayName, displayNameLocalized, roles, permissions }.
 *
 * Every staff role may ask, reviewers included (middleware/auth.ts); anyone else gets 403 `staff_only`. The app only
 * shows and hides by this: every route checks the roles itself.
 */
import { Hono } from 'hono';
import type { AdminLookupText } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { apiError } from '../lib/api-error';
import { lookupMany, type MetaEnv } from '../lib/moderation/reportMeta';
import { permissionsFor } from '../lib/roles';

export interface StaffMe {
  userId: string;
  /** null when the profile holds none, or it cannot be read */
  displayName: string | null;
  displayNameLocalized: AdminLookupText;
  roles: string[];
  permissions: string[];
}

const app = new Hono<{ Bindings: AdminBindings; Variables: { auth?: AuthContext } }>();

app.get('/', async (c) => {
  const auth = c.get('auth');
  if (!auth?.userId) return apiError(c, 401, 'authentication_required');
  const user = (await lookupMany(c.env as unknown as MetaEnv, [], [auth.userId], true))?.users.get(auth.userId);
  const result: StaffMe = {
    userId: auth.userId,
    displayName: user?.displayName ?? null,
    displayNameLocalized: user?.displayNameLocalized ?? {},
    roles: auth.roles ?? [],
    permissions: permissionsFor(auth.roles),
  };
  return c.json({ success: true, result }, 200, { 'Cache-Control': 'private, no-store' });
});

export default app;
