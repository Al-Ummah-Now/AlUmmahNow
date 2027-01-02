/**
 * `ads.campaign.approve` (wiki AUN-ADS §6; docs/features/ads.md §Approval): one version of a campaign starts to show. The rule's
 * floor asks for at least one other person; here, nobody who wrote any of it can approve it either, the approver needs
 * ads:manage whoever the rule names, and confirms the four checks. Starting a stopped campaign again is the same request.
 *
 * What was asked for must still be so when it is approved: a newer version, a stop, a deletion, a refused sponsor or a
 * last day that has passed makes the request stale.
 */
import {
  AD_APPROVAL_CHECK_LABELS,
  AD_APPROVAL_CHECKS,
  AD_LANGUAGE_LABELS,
  AD_PLATFORM_LABELS,
  AD_SURFACE_LABELS,
  AD_VERSION_FIELD,
  AD_WEIGHT_LABELS,
  formatDate,
  type AdCampaignStatus,
  type AdRevisionView,
  type WorkflowActionType,
  type WorkflowActor,
  type WorkflowField,
  type WorkflowFieldKind,
  type WorkflowLocalized,
  type WorkflowRequestView,
} from '@al-ummah/shared-types';
import { AD_CAMPAIGN_KIND, campaignViews, readCampaign, readSponsor, type CampaignRow } from '../ads/campaigns';
import { writeAudit } from '../content/audit';
import { logger } from '../logger';
import { hasPermission } from '../roles';
import type { D1Database } from '../types';
import { closeStaleRequest, registerWorkflowExecutor, WorkflowError } from './engine';
import type { WorkflowCtx, WorkflowEvent, WorkflowExecutor } from './types';

export const AD_APPROVAL_TYPE: WorkflowActionType = 'ads.campaign.approve';

export interface AdApprovalPayload {
  campaignId: string;
  revision: number;
  /** The campaign as it was when the approval was asked for: seconds pass while its link is followed */
  status: AdCampaignStatus;
  stoppedAt: string | null;
}

async function campaignOf(ctx: WorkflowCtx, p: AdApprovalPayload): Promise<CampaignRow> {
  const row = await readCampaign(ctx.db, p.campaignId);
  if (!row) throw new WorkflowError(404, 'not_found');
  return row;
}

const revisionRow = (db: D1Database, p: Pick<AdApprovalPayload, 'campaignId' | 'revision'>) =>
  db.prepare('SELECT sponsor_id, starts_at, ends_at FROM ad_campaign_revisions WHERE campaign_id = ? AND revision = ?').bind(p.campaignId, p.revision).first<{ sponsor_id: string; starts_at: string; ends_at: string }>();

async function standing(ctx: WorkflowCtx, p: AdApprovalPayload) {
  const [row, revision] = await Promise.all([campaignOf(ctx, p), revisionRow(ctx.db, p)]);
  const sponsor = revision ? await readSponsor(ctx.db, revision.sponsor_id) : null;
  const usable = !!sponsor && !sponsor.deleted_at && !sponsor.refused_at;
  const over = !revision || revision.ends_at <= ctx.now().toISOString();
  /** Everything that has to be the same at the proposal, the approval and the start */
  const fingerprint = JSON.stringify([row.revision, row.approved_revision, row.status, row.stopped_at, row.deleted_at, usable, over]);
  return { row, sponsor, usable, over, fingerprint };
}

/**
 * Everyone whose words the approval would let through: who made the campaign, and who wrote a version since the approved
 * one. Someone else's small edit on top doesn't make the rest of it theirs.
 */
async function wrote(db: D1Database, p: AdApprovalPayload, userId: string): Promise<boolean> {
  const found = await db
    .prepare(
      `SELECT 1 AS found FROM ad_campaigns c WHERE c.id = ?1 AND (c.created_by = ?3 OR EXISTS (
         SELECT 1 FROM ad_campaign_revisions v WHERE v.campaign_id = c.id AND v.created_by = ?3 AND v.revision <= ?2 AND (v.revision > COALESCE(c.approved_revision, 0) OR v.revision = ?2)))`,
    )
    .bind(p.campaignId, p.revision, userId)
    .first<{ found: number }>();
  return !!found;
}
const mayManage = (actor: WorkflowActor) => hasPermission([...actor.roles], 'ads:manage');

const both = (en: string, ar: string): WorkflowLocalized => ({ en, ar });
/** A US Eastern day as it is, the same for every reader: an instant would be another day in another zone. */
const dayText = (day: string): WorkflowLocalized => {
  const text = (locale: string) => formatDate(locale, `${day}T00:00:00Z`, { dateStyle: 'long', timeZone: 'UTC' });
  return both(text('en'), text('ar'));
};

/** The card in words, for the approvals page, the notices and the native Admin app; the Ads page shows the card itself. */
function fields(before: AdRevisionView | null, after: AdRevisionView): WorkflowField[] {
  const field = (key: string, label: WorkflowLocalized, kind: WorkflowFieldKind, of: (r: AdRevisionView) => unknown, enumLabels?: Record<string, WorkflowLocalized>): WorkflowField =>
    ({ key, label, kind, before: before ? (of(before) ?? null) : null, after: of(after) ?? null, ...(enumLabels ? { enumLabels } : {}) });
  const days = Object.fromEntries([before, after].flatMap((r) => (r ? [r.firstDay, r.lastDay] : [])).map((day) => [day, dayText(day)]));
  const all = [
    // The page shows the card itself only when it is this version
    field(AD_VERSION_FIELD, both('Version', 'النسخة'), 'count', (r) => r.revision),
    field('sponsorEn', both('Sponsor (English)', 'الراعي (بالإنجليزية)'), 'text', (r) => r.sponsor.nameEn),
    field('sponsorAr', both('Sponsor (Arabic)', 'الراعي (بالعربية)'), 'text', (r) => r.sponsor.nameAr),
    field('paidByEn', both('Paid by (English)', 'الجهة الدافعة (بالإنجليزية)'), 'text', (r) => r.paidByEn),
    field('paidByAr', both('Paid by (Arabic)', 'الجهة الدافعة (بالعربية)'), 'text', (r) => r.paidByAr),
    field('link', both('Link', 'الرابط'), 'text', (r) => r.linkUrl),
    field('image', both('Picture', 'الصورة'), 'text', (r) => r.imageUrl),
    field('headlineEn', both('Headline (English)', 'العنوان (بالإنجليزية)'), 'text', (r) => r.texts.en?.headline),
    field('bodyEn', both('Text (English)', 'النص (بالإنجليزية)'), 'text', (r) => r.texts.en?.body),
    field('altEn', both('Picture description (English)', 'وصف الصورة (بالإنجليزية)'), 'text', (r) => r.texts.en?.alt),
    field('headlineAr', both('Headline (Arabic)', 'العنوان (بالعربية)'), 'text', (r) => r.texts.ar?.headline),
    field('bodyAr', both('Text (Arabic)', 'النص (بالعربية)'), 'text', (r) => r.texts.ar?.body),
    field('altAr', both('Picture description (Arabic)', 'وصف الصورة (بالعربية)'), 'text', (r) => r.texts.ar?.alt),
    field('firstDay', both('First day', 'أول يوم'), 'enum', (r) => r.firstDay, days),
    field('lastDay', both('Last day', 'آخر يوم'), 'enum', (r) => r.lastDay, days),
    field('surfaces', both('Places', 'الأماكن'), 'list', (r) => r.surfaces, AD_SURFACE_LABELS),
    field('platforms', both('Platforms', 'المنصات'), 'list', (r) => r.platforms, AD_PLATFORM_LABELS),
    field('languages', both('Languages', 'اللغات'), 'list', (r) => r.languages, AD_LANGUAGE_LABELS),
    field('weight', both('How often', 'مدى التكرار'), 'enum', (r) => String(r.weight), Object.fromEntries(Object.entries(AD_WEIGHT_LABELS))),
  ];
  return all.filter((f) => f.before !== null || f.after !== null);
}

const adExecutor: WorkflowExecutor<AdApprovalPayload, { revision: number }> = {
  type: AD_APPROVAL_TYPE,
  target: (p) => ({ kind: AD_CAMPAIGN_KIND, id: p.campaignId }),
  canPropose: async (_ctx, actor) => mayManage(actor),
  async validate(ctx, input) {
    const { campaignId, revision, status, stoppedAt } = (input ?? {}) as Partial<AdApprovalPayload>;
    if (typeof campaignId !== 'string' || typeof revision !== 'number' || !status) throw new WorkflowError(400, 'invalid_request');
    const p: AdApprovalPayload = { campaignId, revision, status, stoppedAt: stoppedAt ?? null };
    await campaignOf(ctx, p);
    return p;
  },
  async describe(ctx, p) {
    // Refused here, from the same reading as the fingerprint: one that is saved already unusable would match itself at the approval
    const { row, sponsor, usable, over, fingerprint } = await standing(ctx, p);
    if (row.deleted_at || row.revision !== p.revision || row.status !== p.status || row.stopped_at !== p.stoppedAt) throw new WorkflowError(409, 'version_conflict');
    // Someone else's request for this version was approved while the link was followed
    if (row.status === 'approved' && row.approved_revision === p.revision) throw new WorkflowError(409, 'already_approved');
    if (!usable) throw new WorkflowError(400, 'invalid_request', { fields: { sponsorId: sponsor?.refused_at ? 'refused' : 'not_found' } });
    if (over) throw new WorkflowError(409, 'dates_over');
    const [view] = await campaignViews(ctx.env as object, ctx.db, [row], ctx.now().getTime());
    const after = view!.latest;
    const again = row.status === 'stopped' && row.approved_revision === p.revision;
    const before = view!.approved;
    return {
      title: again ? both(`Start the ad of ${after.sponsor.nameEn} again`, `إعادة تشغيل إعلان ${after.sponsor.nameAr}`) : both(`Ad of ${after.sponsor.nameEn}`, `إعلان ${after.sponsor.nameAr}`),
      fields: fields(before, after),
      baseVersion: fingerprint,
    };
  },
  currentVersion: async (ctx, p) => (await standing(ctx, p)).fingerprint,
  // The proposer is stopped by the rule itself
  approverBlocks: async (ctx, p, actorId, actor) => [
    ...((await wrote(ctx.db, p, actorId)) ? ['wrote_ad'] : []),
    // A rule can name anyone, and the finance list
    ...(mayManage(actor) ? [] : ['no_ads_permission']),
  ],
  refuseWithoutApprovers: true,
  // They can't refuse it, and nobody can edit it while it waits
  mayWithdraw: async (ctx, p, actor) => mayManage(actor) && (await wrote(ctx.db, p, actor.userId)),
  approvalChecks: AD_APPROVAL_CHECKS.map((key) => ({ key, label: AD_APPROVAL_CHECK_LABELS[key] })),
  async applyStatements(ctx, p, request) {
    const revision = await revisionRow(ctx.db, p);
    if (!revision) throw new Error('The version of the ad is gone');
    const at = ctx.now().toISOString();
    return {
      statements: [
        // Changed since it was read a moment ago (a stop, an edit, a refused sponsor): breaks the CHECK on revision, and nothing is applied
        ctx.db
          .prepare(
            `UPDATE ad_campaigns SET revision = 0 WHERE id = ? AND NOT (revision = ? AND status = ? AND stopped_at IS ? AND deleted_at IS NULL AND EXISTS (
               SELECT 1 FROM ad_campaign_revisions v JOIN ad_sponsors s ON s.id = v.sponsor_id
               WHERE v.campaign_id = ad_campaigns.id AND v.revision = ad_campaigns.revision AND v.ends_at > ? AND s.deleted_at IS NULL AND s.refused_at IS NULL))`,
          )
          .bind(p.campaignId, p.revision, p.status, p.stoppedAt, at),
        ctx.db
          .prepare(
            `UPDATE ad_campaigns SET status = 'approved', approved_revision = ?, approved_at = ?, approved_by = ?, starts_at = ?, ends_at = ?, stopped_at = NULL, stopped_by = NULL, stop_reason = NULL,
               link_checked_at = NULL, link_failures = 0, link_problem = NULL, updated_at = ? WHERE id = ?`,
          )
          .bind(p.revision, at, request.approvedBy[request.approvedBy.length - 1] ?? null, revision.starts_at, revision.ends_at, at, p.campaignId),
      ],
      result: { revision: p.revision },
    };
  },
};

export const registerAdExecutor = (): void => registerWorkflowExecutor(adExecutor);

/**
 * After campaigns were stopped or their sponsor was refused: a request that waits can't be approved any more, and left
 * open it would only keep its campaign from being edited. The change stands whatever happens here.
 */
export async function closeAdRequests(ctx: WorkflowCtx, campaignIds: readonly string[]): Promise<void> {
  for (const id of campaignIds) {
    await closeStaleRequest(ctx, AD_APPROVAL_TYPE, AD_CAMPAIGN_KIND, id).catch((error) => logger.error('[Ads] The request of a stopped campaign stayed open', { campaignId: id, error: String(error) }));
  }
}

/** The steps of an approval in the campaign's own history too, where the request's page is not open. */
export async function writeAdHistory(reports: D1Database, e: WorkflowEvent, request: WorkflowRequestView): Promise<void> {
  if (e.kind === 'commented') return;
  // "Applied" follows its approval at once, and says nothing new: unless starting it failed first
  if (e.kind === 'applied' && !request.steps.some((s) => s.kind === 'fail')) return;
  const retried = e.kind === 'applied' ? request.steps.filter((s) => s.kind === 'retry').pop()?.actor : undefined;
  const note = e.kind === 'proposed' ? request.reason : (request.steps[request.steps.length - 1]?.note ?? null);
  await writeAudit(reports, { kind: AD_CAMPAIGN_KIND, id: request.target.id, action: `ads.campaign-${e.kind}`, actorId: retried ?? e.actor, details: { workflowRequest: e.requestId, note } }).catch((error) =>
    logger.error('[Ads] History write failed', { requestId: e.requestId, kind: e.kind, error: String(error) }),
  );
}
