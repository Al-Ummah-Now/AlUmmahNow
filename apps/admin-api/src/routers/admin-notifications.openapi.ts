import { fromHono } from 'chanfana';
import { Hono } from 'hono';
import { z } from 'zod';
import { STAFF_ALERT_KINDS } from '@al-ummah/shared-types';
import { notificationCategories } from '../lib/admin-notifications';

const category = z.enum(notificationCategories);
const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const readChange = z.union([
  z.object({ id: positiveId, read: z.boolean() }),
  z.object({ all: z.literal(true), read: z.literal(true) }),
]);
export const emailChange = z.object({ category, enabled: z.boolean(), locale: z.enum(['en', 'ar']) });
export const pushChange = z.object({ kind: z.enum(STAFF_ALERT_KINDS), enabled: z.boolean() });
const page = z.object({
  items: z.array(z.object({
    id: positiveId,
    category,
    detail: z.string().nullable(),
    href: z.string(),
    createdAt: z.string(),
    isRead: z.boolean(),
  })),
  unread: z.number().int().nonnegative(),
  next: positiveId.nullable(),
  email: z.partialRecord(category, z.boolean()),
  /** The Admin app alerts this person may have, and which are on. */
  push: z.partialRecord(z.enum(STAFF_ALERT_KINDS), z.boolean()),
});
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });
const success = <T extends z.ZodType>(result: T) => ({
  description: 'Success',
  content: json(z.object({ success: z.literal(true), result })),
});
const responses = {
  400: { description: 'Invalid query or body' },
  403: { description: 'Admin or moderator access required' },
};
const ok = success(z.object({ ok: z.literal(true) }));

export function registerAdminNotificationContract(openapi: ReturnType<typeof fromHono>) {
  openapi.registry.registerPath({
    method: 'get', path: '/api/notifications', operationId: 'listAdminNotifications',
    summary: 'List notifications, email preferences and Admin app alerts for the current admin',
    request: { query: z.object({ before: positiveId.optional() }) },
    responses: { 200: success(page), ...responses },
  });
  openapi.registry.registerPath({
    method: 'post', path: '/api/notifications/read', operationId: 'setAdminNotificationsRead',
    summary: 'Update notification read state for the current admin',
    request: { body: { required: true, content: json(readChange) } },
    responses: { 200: ok, ...responses },
  });
  openapi.registry.registerPath({
    method: 'put', path: '/api/notifications/email', operationId: 'setAdminNotificationEmail',
    summary: 'Set an hourly email preference for the current admin',
    request: { body: { required: true, content: json(emailChange) } },
    responses: { 200: ok, ...responses },
  });
  openapi.registry.registerPath({
    method: 'put', path: '/api/notifications/push', operationId: 'setAdminNotificationPush',
    summary: 'Turn an Admin app alert on or off for the current admin',
    request: { body: { required: true, content: json(pushChange) } },
    responses: { 200: ok, ...responses },
  });
}

export function adminNotificationContract() {
  const router = fromHono(new Hono(), {
    schema: { info: { title: 'Al Ummah Now Admin Notifications API', version: '1.0.0' } },
  });
  registerAdminNotificationContract(router);
  return router.schema;
}
