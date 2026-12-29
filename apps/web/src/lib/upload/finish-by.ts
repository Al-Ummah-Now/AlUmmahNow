/**
 * The last day to finish an upload. The server sends it as a plain date ("2027-01-11"), and only when
 * the upload is removed otherwise; it is the same day everywhere, so it is never moved into a time zone.
 */
import { formatDate, type FormatLocale } from '@al-ummah/shared-types';

const DAY_MS = 86_400_000;
/** Said this many days ahead, like the server's own notice. */
const SAID_DAYS_AHEAD = 2;

function dayOf(finishBy: string | undefined): number | null {
  if (!finishBy || !/^\d{4}-\d{2}-\d{2}$/.test(finishBy)) return null;
  const at = Date.parse(`${finishBy}T00:00:00Z`);
  return Number.isNaN(at) ? null : at;
}

/** The day to say ("January 11" / «١١ يناير»), or null while it is not near (or nothing is removed). */
export function finishByText(locale: FormatLocale, finishBy: string | undefined, now = new Date()): string | null {
  const day = dayOf(finishBy);
  if (day === null) return null;
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  if (day - today > SAID_DAYS_AHEAD * DAY_MS) return null;
  return formatDate(locale, day, { month: 'long', day: 'numeric', timeZone: 'UTC' });
}
