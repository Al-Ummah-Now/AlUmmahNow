/**
 * Which US Eastern days an ad could be seen on, and which of them are added up (docs/features/ads.md §Results). A day is
 * added up when it has a row without an ad in `ad_daily_totals`, written in the same batch as its counts. A day that an ad
 * ran on and that has none is missing: the night catches up with it, and until then the results and the report name it.
 */
import { adDayOf, adDayStart } from '@al-ummah/shared-types';
import type { D1Database, D1PreparedStatement } from '../types';

const DAY_MS = 86_400_000;
/** The marker's `creative_id`: no ad has it, so nothing that asks for an ad's counts sees it. */
export const ADDED_UP = '';

export const markDay = (db: D1Database, day: string): D1PreparedStatement =>
  db.prepare("INSERT OR IGNORE INTO ad_daily_totals (day, creative_id, surface, platform, language) VALUES (?, ?, '', '', '')").bind(day, ADDED_UP);

interface Span {
  from: number;
  /** The first moment after it */
  to: number;
}

export const dayAfter = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
const overlaps = (day: Span, spans: readonly Span[]) => spans.some((s) => s.from < day.to && s.to > day.from);
const spanOf = (day: string): Span => ({ from: adDayStart(day)!.getTime(), to: adDayStart(dayAfter(day))!.getTime() });

/** When the `ads` switch was on, from its own history: without any change it never was. */
async function switchSpans(db: D1Database): Promise<Span[]> {
  const { results = [] } = await db.prepare("SELECT new_enabled AS enabled, created_at AS at FROM feature_switch_changes WHERE key = 'ads' ORDER BY version").all<{ enabled: number; at: string }>();
  return results.flatMap((c, i) => (c.enabled ? [{ from: Date.parse(c.at), to: results[i + 1] ? Date.parse(results[i + 1]!.at) : Infinity }] : []));
}

interface VersionRow {
  campaign: string;
  revision: number;
  starts_at: string;
  ends_at: string;
  created_at: string;
  approved_revision: number;
  approved_at: string | null;
  stopped_at: string | null;
}

/**
 * When the versions of a campaign, or of all, could be seen. The campaign's own dates are only those of the version approved
 * last, so each version's own are read. When an older one was approved is not kept: it counts from when it was written, which
 * may ask for a day too many and never for one too few.
 */
async function versionSpans(db: D1Database, campaignId: string | null): Promise<Span[]> {
  const { results = [] } = await db
    .prepare(
      `SELECT r.campaign_id AS campaign, r.revision, r.starts_at, r.ends_at, r.created_at, c.approved_revision, c.approved_at, c.stopped_at
       FROM ad_campaigns c JOIN ad_campaign_revisions r ON r.campaign_id = c.id AND r.revision <= c.approved_revision ${campaignId === null ? '' : 'WHERE c.id = ?'}`,
    )
    .bind(...(campaignId === null ? [] : [campaignId]))
    .all<VersionRow>();
  return results.flatMap((v) => {
    const now = v.revision === v.approved_revision;
    // An older version was last seen when a newer one was approved, the approved one when it was stopped
    const cut = now ? v.stopped_at : v.approved_at;
    const span = { from: Math.max(Date.parse(v.starts_at), Date.parse(v.created_at)), to: Math.min(Date.parse(v.ends_at), cut ? Date.parse(cut) : Infinity) };
    return span.to > span.from ? [span] : [];
  });
}

export interface AdDays {
  /** The switch was on at some time of the day */
  on(day: string): boolean;
  /** An ad could be seen on it */
  ran(day: string): boolean;
  /** The first day the switch was on; null when it never was */
  first: string | null;
  addedUp: ReadonlySet<string>;
}

export async function adDays(db: D1Database, campaignId: string | null = null): Promise<AdDays> {
  const [on, versions, marks] = await Promise.all([switchSpans(db), versionSpans(db, campaignId), db.prepare('SELECT day FROM ad_daily_totals WHERE creative_id = ?').bind(ADDED_UP).all<{ day: string }>()]);
  const seen = versions.flatMap((v) => on.map((s) => ({ from: Math.max(v.from, s.from), to: Math.min(v.to, s.to) })).filter((x) => x.to > x.from));
  return {
    on: (day) => overlaps(spanOf(day), on),
    ran: (day) => overlaps(spanOf(day), seen),
    first: on.length ? adDayOf(on[0]!.from) : null,
    addedUp: new Set((marks.results ?? []).map((m) => m.day)),
  };
}
