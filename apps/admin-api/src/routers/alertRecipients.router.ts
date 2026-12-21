/**
 * /api/alert-recipients — who gets each kind of operational mail (#1433; videos admin → Platform
 * settings → Alert recipients). Admins and super admins read (ops:read, like the other operations
 * pages; the lists are staff and operations addresses); super admins (ops:manage) change it.
 * Answers are never cached (private, no-store).
 *
 *   GET  /          { recipients, defaults, limits, saved, updatedAt, updatedBy, staffAddresses (listed addresses of admin accounts) }
 *   PUT  /          { recipients }  → { changed, statusMirrored, result }; every kind, 1–10 addresses (cost 0–10); audited in site_settings_log
 *   GET  /history   the latest changes, newest first
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { Hono, type Context } from 'hono';
import { ALERT_RECIPIENT_LIMITS, alertRecipientsProblemMessage, defaultAlertRecipients, validateAlertRecipients } from '@al-ummah/shared-types';
import { hasPermission } from '../lib/roles';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import { readAlertRecipientsHistory, readAlertRecipientsState, staffAddressesAmong, writeAlertRecipients } from '../lib/alert-recipients';
import type { AdminBindings, AuthContext } from '../base/types';
import { pageLimit } from '../middleware/page-limit';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';

app.onError((error, c) => {
  logger.error('[AlertRecipients] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  if (!hasPermission(c.get('auth')?.roles, 'ops:read')) {
    logger.warn('[AlertRecipients] Permission denied', { userId: actorOf(c), method: c.req.method });
    return apiError(c, 403, 'forbidden', { error: 'Only admins see the alert recipients' });
  }
  return next();
});

async function view(c: C, fresh = false) {
  const { support } = brandOfEnv(c.env).email;
  const state = await readAlertRecipientsState(c.env.REPORTS_DB, support, fresh);
  const staffAddresses = await staffAddressesAmong(c.env.REPORTS_DB, Object.values(state.recipients).flat());
  return { ...state, staffAddresses, defaults: defaultAlertRecipients(support), limits: ALERT_RECIPIENT_LIMITS, canEdit: hasPermission(c.get('auth')?.roles, 'ops:manage') };
}

app.get('/', async (c) => c.json({ success: true, result: await view(c, true) }));

app.get('/history', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 10);
  return c.json({ success: true, result: { entries: await readAlertRecipientsHistory(c.env.REPORTS_DB, limit) } });
});

app.put('/', async (c) => {
  if (!hasPermission(c.get('auth')?.roles, 'ops:manage')) {
    logger.warn('[AlertRecipients] Permission denied', { userId: actorOf(c) });
    return apiError(c, 403, 'forbidden', { error: 'Only super admins change the alert recipients' });
  }
  const body = (await c.req.json().catch(() => null)) as { recipients?: unknown } | null;
  const parsed = validateAlertRecipients(body?.recipients);
  if ('error' in parsed) return apiError(c, 400, 'invalid_recipients', { error: alertRecipientsProblemMessage(parsed.error), problem: parsed.error });
  const { changed, statusMirrored } = await writeAlertRecipients(c.env, parsed.value, actorOf(c));
  if (changed) logger.info('[AlertRecipients] Recipients changed', { actorId: actorOf(c), statusMirrored, counts: Object.fromEntries(Object.entries(parsed.value).map(([k, v]) => [k, v.length])) });
  return c.json({ success: true, changed, statusMirrored, result: { ...(await view(c)), statusMirrored } });
});

export default app;
