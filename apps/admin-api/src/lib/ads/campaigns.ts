/**
 * Sponsors, campaigns and their versions in the search database (wiki AUN-ADS §4; docs/features/ads.md). A version is never
 * changed: saving a campaign writes a new one with the sponsor's names as they are at that moment, and only the approved
 * version is ever shown.
 */
import {
  AD_LANGUAGES,
  adCampaignState,
  adWindow,
  adWindowDays,
  type AdCampaignInput,
  type AdCampaignState,
  type AdCampaignStatus,
  type AdCampaignView,
  type AdLanguage,
  type AdLinkCheckProblem,
  type AdPlatform,
  type AdRevisionView,
  type AdSponsorKind,
  type AdSponsorView,
  type AdSurface,
  type AdWeight,
} from '@al-ummah/shared-types';
import { brandOriginOfEnv } from '@al-ummah/tenancy';
import type { D1Database, D1PreparedStatement } from '../types';
import { openRequests } from '../workflows/engine';

/** The target of an approval request (workflow_requests), and the audit kind. */
export const AD_CAMPAIGN_KIND = 'ad-campaign';

const newId = (prefix: 'ads' | 'adk' | 'adc') => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
export const newSponsorId = () => newId('ads');
export const newCampaignId = () => newId('adk');

export interface SponsorRow {
  id: string;
  name_en: string;
  name_ar: string;
  website: string;
  kind: AdSponsorKind;
  internal_note: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  refused_at: string | null;
  refused_by: string | null;
  refuse_reason: string | null;
  deleted_at: string | null;
}

const SPONSOR_COLUMNS = 'id, name_en, name_ar, website, kind, internal_note, created_by, created_at, updated_at, refused_at, refused_by, refuse_reason, deleted_at';

export const sponsorView = (r: SponsorRow): AdSponsorView => ({
  id: r.id,
  nameEn: r.name_en,
  nameAr: r.name_ar,
  website: r.website,
  kind: r.kind,
  internalNote: r.internal_note,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  refused: r.refused_at ? { at: r.refused_at, by: r.refused_by ?? 'unknown', reason: r.refuse_reason ?? '' } : null,
  deletedAt: r.deleted_at,
});

export const readSponsor = (db: D1Database, id: string): Promise<SponsorRow | null> =>
  db.prepare(`SELECT ${SPONSOR_COLUMNS} FROM ad_sponsors WHERE id = ?`).bind(id).first<SponsorRow>();

/** A page of a list, newest first. The cursor is the last row's place. */
export interface Page<T> {
  items: T[];
  next: string | null;
}

const cursorOf = (r: { created_at: string; id: string }) => `${r.created_at}|${r.id}`;
function afterCursor(cursor: string | null): { sql: string; args: string[] } {
  const at = cursor?.indexOf('|') ?? -1;
  return cursor && at > 0 ? { sql: '(created_at, id) < (?, ?)', args: [cursor.slice(0, at), cursor.slice(at + 1)] } : { sql: '1 = 1', args: [] };
}

export async function listSponsors(db: D1Database, opts: { deleted: boolean; cursor: string | null; limit: number }): Promise<Page<AdSponsorView>> {
  const after = afterCursor(opts.cursor);
  const { results = [] } = await db
    .prepare(`SELECT ${SPONSOR_COLUMNS} FROM ad_sponsors WHERE deleted_at IS ${opts.deleted ? 'NOT ' : ''}NULL AND ${after.sql} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(...after.args, opts.limit + 1)
    .all<SponsorRow>();
  const page = results.slice(0, opts.limit);
  return { items: page.map(sponsorView), next: results.length > opts.limit ? cursorOf(page[page.length - 1]!) : null };
}

// ---------------------------------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------------------------------

export interface CampaignRow {
  id: string;
  sponsor_id: string;
  name: string;
  status: AdCampaignStatus;
  revision: number;
  approved_revision: number | null;
  approved_at: string | null;
  approved_by: string | null;
  starts_at: string | null;
  ends_at: string | null;
  stopped_at: string | null;
  stopped_by: string | null;
  stop_reason: string | null;
  link_checked_at: string | null;
  link_failures: number;
  link_problem: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface RevisionRow {
  campaign_id: string;
  revision: number;
  sponsor_id: string;
  sponsor_name_en: string;
  sponsor_name_ar: string;
  sponsor_kind: AdSponsorKind;
  sponsor_website: string;
  paid_by_en: string | null;
  paid_by_ar: string | null;
  link_url: string;
  image_key: string;
  surfaces: string;
  platforms: string;
  languages: string;
  starts_at: string;
  ends_at: string;
  weight: number;
  created_by: string;
  created_at: string;
}

interface CreativeRow {
  id: string;
  campaign_id: string;
  revision: number;
  language: AdLanguage;
  headline: string;
  body: string | null;
  alt: string;
}

const CAMPAIGN_COLUMNS =
  'id, sponsor_id, name, status, revision, approved_revision, approved_at, approved_by, starts_at, ends_at, stopped_at, stopped_by, stop_reason, link_checked_at, link_failures, link_problem, created_by, created_at, updated_at, deleted_at';

export const readCampaign = (db: D1Database, id: string): Promise<CampaignRow | null> =>
  db.prepare(`SELECT ${CAMPAIGN_COLUMNS} FROM ad_campaigns WHERE id = ?`).bind(id).first<CampaignRow>();

function revisionView(r: RevisionRow, creatives: readonly CreativeRow[], images: string): AdRevisionView {
  const texts: AdRevisionView['texts'] = {};
  for (const c of creatives) texts[c.language] = { creativeId: c.id, headline: c.headline, body: c.body, alt: c.alt };
  return {
    revision: r.revision,
    sponsor: { id: r.sponsor_id, nameEn: r.sponsor_name_en, nameAr: r.sponsor_name_ar, kind: r.sponsor_kind, website: r.sponsor_website },
    paidByEn: r.paid_by_en,
    paidByAr: r.paid_by_ar,
    linkUrl: r.link_url,
    imageKey: r.image_key,
    imageUrl: `${images}${r.image_key}`,
    texts,
    surfaces: JSON.parse(r.surfaces) as AdSurface[],
    platforms: JSON.parse(r.platforms) as AdPlatform[],
    languages: JSON.parse(r.languages) as AdLanguage[],
    ...adWindowDays(r.starts_at, r.ends_at),
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    weight: r.weight as AdWeight,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** Where a picture is served: our own image host. */
function imagesOrigin(env: object): string {
  const origin = brandOriginOfEnv(env, 'images');
  if (!origin) throw new Error('The brand has no image host');
  return origin;
}

/** The campaigns with their newest and approved versions, in the order given. */
export async function campaignViews(env: object, db: D1Database, rows: readonly CampaignRow[], now: number): Promise<AdCampaignView[]> {
  if (!rows.length) return [];
  const images = imagesOrigin(env);
  const wanted = rows.flatMap((r) => [...new Set([r.revision, r.approved_revision ?? r.revision])].map((revision) => [r.id, revision] as const));
  const revisions = new Map<string, AdRevisionView>();
  const key = (campaign: string, revision: number) => `${campaign}@${revision}`;
  // D1 takes 100 values in a statement: two for each version
  for (let i = 0; i < wanted.length; i += 45) {
    const part = wanted.slice(i, i + 45);
    const where = `(campaign_id, revision) IN (VALUES ${part.map(() => '(?, ?)').join(', ')})`;
    const args = part.flat();
    const [found, texts] = await Promise.all([
      db.prepare(`SELECT * FROM ad_campaign_revisions WHERE ${where}`).bind(...args).all<RevisionRow>(),
      db.prepare(`SELECT id, campaign_id, revision, language, headline, body, alt FROM ad_creatives WHERE ${where}`).bind(...args).all<CreativeRow>(),
    ]);
    for (const r of found.results ?? []) {
      revisions.set(key(r.campaign_id, r.revision), revisionView(r, (texts.results ?? []).filter((t) => t.campaign_id === r.campaign_id && t.revision === r.revision), images));
    }
  }
  const open = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 90) {
    for (const r of await openRequests({ db }, 'ads.campaign.approve', rows.slice(i, i + 90).map((c) => `${AD_CAMPAIGN_KIND}:${c.id}`))) open.set(r.target, r.id);
  }
  return rows.map((r) => {
    const latest = revisions.get(key(r.id, r.revision));
    if (!latest) throw new Error(`The campaign ${r.id} has no version ${r.revision}`);
    const requestId = open.get(`${AD_CAMPAIGN_KIND}:${r.id}`) ?? null;
    return {
      id: r.id,
      sponsorId: r.sponsor_id,
      name: r.name,
      status: r.status,
      state: adCampaignState({ status: r.status, startsAt: r.starts_at, endsAt: r.ends_at, waiting: requestId !== null }, now),
      latest,
      approved: r.approved_revision !== null && r.approved_revision !== r.revision ? (revisions.get(key(r.id, r.approved_revision)) ?? null) : null,
      approvedRevision: r.approved_revision,
      approvedAt: r.approved_at,
      approvedBy: r.approved_by,
      requestId,
      stopped: r.stopped_at ? { at: r.stopped_at, by: r.stopped_by ?? 'unknown', reason: r.stop_reason ?? '' } : null,
      link: { checkedAt: r.link_checked_at, failures: r.link_failures, problem: r.link_problem as AdLinkCheckProblem | null },
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      deletedAt: r.deleted_at,
    };
  });
}

/** An open approval request of the campaign. */
export const WAITING_SQL = `EXISTS (SELECT 1 FROM workflow_requests w WHERE w.open_key = 'ads.campaign.approve:${AD_CAMPAIGN_KIND}:' || ad_campaigns.id)`;
/**
 * The campaigns of a sponsor: the newest version is its, or the approved one, which people see while a newer one is written
 * for someone else. `sponsor`: a column or `?`, used twice.
 */
export const ofSponsorSql = (sponsor: string): string =>
  `(ad_campaigns.sponsor_id = ${sponsor} OR EXISTS (SELECT 1 FROM ad_campaign_revisions v WHERE v.campaign_id = ad_campaigns.id AND v.revision = ad_campaigns.approved_revision AND v.sponsor_id = ${sponsor}))`;

/** Shows or will show. Takes the time now. */
export const RUNNING_SQL = "ad_campaigns.status = 'approved' AND ad_campaigns.ends_at > ?";

/** Stops the campaigns of `where` that show or will show, at once. */
export const stopStatement = (db: D1Database, of: { where: string; args: readonly unknown[] }, by: { actor: string; reason: string; at: string }): D1PreparedStatement =>
  db
    .prepare(`UPDATE ad_campaigns SET status = 'stopped', stopped_at = ?, stopped_by = ?, stop_reason = ?, updated_at = ? WHERE ${of.where} AND ${RUNNING_SQL}`)
    .bind(by.at, by.actor, by.reason, by.at, ...of.args, by.at);

/** The same rules as shared-types adCampaignState, for the list's filter. */
const STATE_SQL: Readonly<Record<AdCampaignState, { sql: string; times: number }>> = {
  draft: { sql: `status = 'draft' AND NOT ${WAITING_SQL}`, times: 0 },
  pending: { sql: `status = 'draft' AND ${WAITING_SQL}`, times: 0 },
  scheduled: { sql: "status = 'approved' AND starts_at > ? AND ends_at > ?", times: 2 },
  showing: { sql: "status = 'approved' AND starts_at <= ? AND ends_at > ?", times: 2 },
  stopped: { sql: "status = 'stopped'", times: 0 },
  ended: { sql: "status = 'approved' AND ends_at <= ?", times: 1 },
};

export async function listCampaigns(
  env: object,
  db: D1Database,
  opts: { state: AdCampaignState | null; sponsorId: string | null; deleted: boolean; cursor: string | null; limit: number },
  now: number,
): Promise<Page<AdCampaignView>> {
  const at = new Date(now).toISOString();
  const after = afterCursor(opts.cursor);
  const where = [`deleted_at IS ${opts.deleted ? 'NOT ' : ''}NULL`, after.sql];
  const args: unknown[] = [...after.args];
  if (opts.sponsorId) {
    where.push(ofSponsorSql('?'));
    args.push(opts.sponsorId, opts.sponsorId);
  }
  if (opts.state) {
    where.push(STATE_SQL[opts.state].sql);
    args.push(...Array<string>(STATE_SQL[opts.state].times).fill(at));
  }
  const { results = [] } = await db
    .prepare(`SELECT ${CAMPAIGN_COLUMNS} FROM ad_campaigns WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(...args, opts.limit + 1)
    .all<CampaignRow>();
  const page = results.slice(0, opts.limit);
  return { items: await campaignViews(env, db, page, now), next: results.length > opts.limit ? cursorOf(page[page.length - 1]!) : null };
}

/** What a version says, as the audit log keeps it: the sponsor as the card names it, not only its id. */
export type AdAuditFields = {
  sponsorId: string;
  sponsorNameEn: string;
  sponsorNameAr: string;
  sponsorWebsite: string;
  sponsorKind: AdSponsorKind;
  name: string;
  paidByEn: string | null;
  paidByAr: string | null;
  linkUrl: string;
  imageKey: string;
  headlineEn: string | null;
  bodyEn: string | null;
  altEn: string | null;
  headlineAr: string | null;
  bodyAr: string | null;
  altAr: string | null;
  surfaces: readonly string[];
  platforms: readonly string[];
  languages: readonly string[];
  firstDay: string;
  lastDay: string;
  weight: number;
};

export function auditFields(v: Omit<AdCampaignInput, 'texts'> & { texts: AdCampaignInput['texts'] | AdRevisionView['texts'] }, sponsor: Pick<AdRevisionView['sponsor'], 'nameEn' | 'nameAr' | 'website' | 'kind'>): AdAuditFields {
  const { en, ar } = v.texts;
  return {
    sponsorId: v.sponsorId,
    sponsorNameEn: sponsor.nameEn,
    sponsorNameAr: sponsor.nameAr,
    sponsorWebsite: sponsor.website,
    sponsorKind: sponsor.kind,
    name: v.name,
    paidByEn: v.paidByEn,
    paidByAr: v.paidByAr,
    linkUrl: v.linkUrl,
    imageKey: v.imageKey,
    headlineEn: en?.headline ?? null,
    bodyEn: en?.body ?? null,
    altEn: en?.alt ?? null,
    headlineAr: ar?.headline ?? null,
    bodyAr: ar?.body ?? null,
    altAr: ar?.alt ?? null,
    surfaces: v.surfaces,
    platforms: v.platforms,
    languages: v.languages,
    firstDay: v.firstDay,
    lastDay: v.lastDay,
    weight: v.weight,
  };
}

/** The same fields of a stored campaign. */
export const auditFieldsOf = (c: AdCampaignView): AdAuditFields => auditFields({ ...c.latest, sponsorId: c.sponsorId, name: c.name }, c.latest.sponsor);

/** Only what differs, before and after. */
export function changedFields<T extends object>(before: T, after: T): { previous: Partial<T>; details: Partial<T> } {
  const previous: Partial<T> = {};
  const details: Partial<T> = {};
  for (const k of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
    previous[k] = before[k];
    details[k] = after[k];
  }
  return { previous, details };
}

/** The sponsor is still as it was read: not changed, deleted or refused since. Takes its id and `updated_at`. */
export const SPONSOR_AS_READ_SQL = 'EXISTS (SELECT 1 FROM ad_sponsors s WHERE s.id = ? AND s.updated_at = ? AND s.deleted_at IS NULL AND s.refused_at IS NULL)';

/**
 * The statements that write a version, after the caller's own on the campaign's row in the same batch: they write only when
 * that one did (the row then has this version and `at`). A version number that exists fails the batch.
 */
export function revisionStatements(db: D1Database, campaignId: string, revision: number, input: AdCampaignInput, sponsor: SponsorRow, actor: string, at: string): D1PreparedStatement[] {
  const window = adWindow(input.firstDay, input.lastDay);
  if (!window) throw new Error('The dates were not checked');
  const WRITTEN = 'EXISTS (SELECT 1 FROM ad_campaigns WHERE id = ? AND revision = ? AND updated_at = ?)';
  const written = [campaignId, revision, at];
  return [
    db
      .prepare(
        `INSERT INTO ad_campaign_revisions (campaign_id, revision, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, paid_by_en, paid_by_ar, link_url, image_key,
           surfaces, platforms, languages, starts_at, ends_at, weight, created_by, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${WRITTEN}`,
      )
      .bind(
        campaignId, revision, sponsor.id, sponsor.name_en, sponsor.name_ar, sponsor.kind, sponsor.website, input.paidByEn, input.paidByAr, input.linkUrl, input.imageKey,
        JSON.stringify(input.surfaces), JSON.stringify(input.platforms), JSON.stringify(input.languages), window.startsAt, window.endsAt, input.weight, actor, at, ...written,
      ),
    ...AD_LANGUAGES.flatMap((language) => {
      const text = input.texts[language];
      return text
        ? [db.prepare(`INSERT INTO ad_creatives (id, campaign_id, revision, language, headline, body, alt, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${WRITTEN}`).bind(newId('adc'), campaignId, revision, language, text.headline, text.body, text.alt, at, ...written)]
        : [];
    }),
  ];
}
