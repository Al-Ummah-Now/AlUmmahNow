/**
 * The contact recipients (Platform settings → Alert recipients, #1433; was CONTACT_INBOX).
 * - inbox mail ("notify"): every listed address that is not an active admin's, because admins
 *   get the admin notification instead (and its email, when they chose it);
 * - Reply-To of the acknowledgement and of staff replies: the first listed address.
 */
import { alertRecipientsFor } from './alert-recipients';
import type { D1Database } from './types';

/** Listed contact addresses that are not an active admin's or super admin's. Never throws. */
export async function contactInboxes(db: D1Database, supportInbox: string): Promise<string[]> {
  const listed = await alertRecipientsFor(db, 'contact', supportInbox);
  if (!listed.length) return [];
  try {
    const marks = listed.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`SELECT lower(email) AS email FROM admin_staff WHERE active = 1 AND role IN ('admin', 'super_admin') AND lower(email) IN (${marks})`)
      .bind(...listed)
      .all<{ email: string }>();
    const staff = new Set((results ?? []).map((r) => r.email));
    return listed.filter((address) => !staff.has(address));
  } catch {
    return listed;
  }
}

/** The address senders reply to. */
export async function contactReplyTo(db: D1Database, supportInbox: string): Promise<string | undefined> {
  return (await alertRecipientsFor(db, 'contact', supportInbox))[0];
}
