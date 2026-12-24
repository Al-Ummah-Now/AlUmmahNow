import { apiError } from '../lib/api-error';
import { emailChange, pushChange, readChange } from './admin-notifications.openapi';
import { notificationEmailPreferences } from '../lib/admin-notification-email';
import { allowedPushAlerts, pushAlertSwitches, setPushAlert } from '../lib/admin-push-alerts';
import { Hono, type Context } from 'hono';
import type { AdminBindings, AuthContext } from '../base/types';
import { allowedNotificationCategories, notificationCutoff, publishNotificationChange } from '../lib/admin-notifications';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
const app = new Hono<Env>();

const scope = (c: Context<Env>) => {
  const auth = c.get('auth');
  const categories = allowedNotificationCategories(auth?.roles ?? []);
  if (!auth?.userId || !categories.length) return null;
  return {
    userId: auth.userId,
    categories,
    filter: `(n.recipient IS NULL OR n.recipient = ?) AND n.created_at >= ? AND n.category IN (${categories.map(() => '?').join(', ')})`,
    bindings: [auth.userId, notificationCutoff(), ...categories],
  };
};

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  if (!scope(c)) return apiError(c, 403, 'forbidden');
  return next();
});

app.get('/', async (c) => {
  const { userId, categories, filter, bindings } = scope(c)!;
  const db = c.env.REPORTS_DB;
  const before = Number(c.req.query('before') ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before) || before < 1) return apiError(c, 400, 'bad_request');
  const join = 'FROM admin_notifications n LEFT JOIN admin_notification_state r ON r.notification_id = n.seq AND r.user_id = ?';
  const [items, count] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT n.seq AS id, n.category, n.detail, n.href, n.created_at AS createdAt, r.user_id IS NOT NULL AS isRead
      ${join} WHERE ${filter} AND n.seq < ? ORDER BY n.seq DESC LIMIT 51`).bind(userId, ...bindings, before),
    db.prepare(`SELECT COUNT(*) AS unread ${join} WHERE ${filter} AND r.user_id IS NULL`).bind(userId, ...bindings),
  ]);
  const preferences = await notificationEmailPreferences(c.env, userId, c.get('auth')?.email);
  const email = Object.fromEntries(categories.filter((category) => category !== 'releases').map((category) => [category, preferences.enabled(category)]));
  const push = await pushAlertSwitches(c.env, userId, c.get('auth')?.roles ?? []);
  const page = (items.results ?? []).slice(0, 50);
  return c.json({ success: true, result: {
    email,
    push,
    items: page.map((item) => ({ ...item, isRead: Boolean(item.isRead) })),
    next: (items.results?.length ?? 0) > 50 ? page.at(-1)?.id : null,
    unread: count.results?.[0]?.unread ?? 0,
  } });
});

app.post('/read', async (c) => {
  const { userId, filter, bindings } = scope(c)!;
  const parsed = readChange.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, 'bad_request');
  const body = parsed.data;
  const ids = 'id' in body ? [body.id] : [];
  const db = c.env.REPORTS_DB;
  const selection = `SELECT n.seq FROM admin_notifications n WHERE ${filter}${ids.length ? ' AND n.seq = ?' : ''}`;
  const result = await db.prepare(body.read
    ? `INSERT OR IGNORE INTO admin_notification_state (user_id, notification_id) SELECT ?, seq FROM (${selection})`
    : `DELETE FROM admin_notification_state WHERE user_id = ? AND notification_id IN (${selection})`)
    .bind(userId, ...bindings, ...ids).run();
  if ((result.meta as { changes?: number } | undefined)?.changes) await publishNotificationChange(c.env);
  return c.json({ success: true, result: { ok: true } });
});

app.put('/email', async (c) => {
  const { userId, categories } = scope(c)!;
  const parsed = emailChange.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || parsed.data.category === 'releases' || !categories.includes(parsed.data.category)) {
    return apiError(c, 400, 'bad_request');
  }
  const body = parsed.data;
  await c.env.REPORTS_DB.prepare(`INSERT INTO admin_notification_email (user_id, category, enabled, locale) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, category) DO UPDATE SET enabled = excluded.enabled, locale = excluded.locale`)
    .bind(userId, body.category, Number(body.enabled), body.locale).run();
  return c.json({ success: true, result: { ok: true } });
});

app.put('/push', async (c) => {
  const { userId } = scope(c)!;
  const parsed = pushChange.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || !allowedPushAlerts(c.get('auth')?.roles ?? []).includes(parsed.data.kind)) return apiError(c, 400, 'bad_request');
  await setPushAlert(c.env, userId, parsed.data.kind, parsed.data.enabled);
  return c.json({ success: true, result: { ok: true } });
});

export default app;
