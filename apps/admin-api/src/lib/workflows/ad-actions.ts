/**
 * `ads.campaign.approve` (wiki AUN-ADS §6; docs/features/ads.md §Approval): one version of a campaign starts to show. The rule's
 * floor asks for at least one other person; here, whoever wrote the version can't approve it either, and the approver
 * confirms the four checks. Starting a stopped campaign again is the same request.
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
  AD_WEIGHT_LABELS,
  type AdRevisionView,
  type WorkflowActionType,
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
import { registerWorkflowExecutor, WorkflowError } from './engine';
import type { WorkflowCtx, WorkflowEvent, WorkflowExecutor } from './types';

export const AD_APPROVAL_TYPE: WorkflowActionType = 'ads.campaign.approve';

export interface AdApprovalPayload {
  campaignId: string;
  revision: number;
}

async function campaignOf(ctx: WorkflowCtx, p: AdApprovalPayload): Promise<CampaignRow> {
  const row = await readCampaign(ctx.db, p.campaignId);
  if (!row) throw new WorkflowError(404, 'not_found');
  return row;
}

const revisionRow = (db: D1Database, p: AdApprovalPayload) =>
  db.prepare('SELECT sponsor_id, starts_at, ends_at, created_by FROM ad_campaign_revisions WHERE campaign_id = ? AND revision = ?').bind(p.campaignId, p.revision).first<{ sponsor_id: string; starts_at: string; ends_at: string; created_by: string }>();

/** Everything that has to be the same at the proposal, the approval and the start. */
async function fingerprint(ctx: WorkflowCtx, p: AdApprovalPayload): Promise<string> {
  const [row, revision] = await Promise.all([campaignOf(ctx, p), revisionRow(ctx.db, p)]);
  const sponsor = revision ? await readSponsor(ctx.db, revision.sponsor_id) : null;
  const usable = !!sponsor && !sponsor.deleted_at && !sponsor.refused_at;
  const over = !revision || revision.ends_at <= ctx.now().toISOString();
  return JSON.stringify([row.revision, row.approved_revision, row.status, row.stopped_at, row.deleted_at, usable, over]);
}

const both = (en: string, ar: string): WorkflowLocalized => ({ en, ar });

/** The card in words, for the approvals page, the notices and the native Admin app; the Ads page shows the card itself. */
function fields(before: AdRevisionView | null, after: AdRevisionView): WorkflowField[] {
  const field = (key: string, label: WorkflowLocalized, kind: WorkflowFieldKind, of: (r: AdRevisionView) => unknown, enumLabels?: Record<string, WorkflowLocalized>): WorkflowField =>
    ({ key, label, kind, before: before ? (of(before) ?? null) : null, after: of(after) ?? null, ...(enumLabels ? { enumLabels } : {}) });
  const all = [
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
    field('startsAt', both('Starts', 'يبدأ'), 'date', (r) => r.startsAt),
    field('endsAt', both('Ends', 'ينتهي'), 'date', (r) => r.endsAt),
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
  canPropose: async (_ctx, actor) => hasPermission([...actor.roles], 'ads:manage'),
  async validate(ctx, input) {
    const { campaignId, revision } = (input ?? {}) as Partial<AdApprovalPayload>;
    if (typeof campaignId !== 'string' || typeof revision !== 'number') throw new WorkflowError(400, 'invalid_request');
    const row = await campaignOf(ctx, { campaignId, revision });
    if (row.deleted_at || row.revision !== revision) throw new WorkflowError(409, 'version_conflict');
    return { campaignId, revision };
  },
  async describe(ctx, p) {
    const row = await campaignOf(ctx, p);
    const [view] = await campaignViews(ctx.env as object, ctx.db, [row], ctx.now().getTime());
    const after = view!.latest;
    const again = row.status === 'stopped' && row.approved_revision === p.revision;
    const before = view!.approved;
    return {
      title: again ? both(`Start the ad of ${after.sponsor.nameEn} again`, `إعادة تشغيل إعلان ${after.sponsor.nameAr}`) : both(`Ad of ${after.sponsor.nameEn}`, `إعلان ${after.sponsor.nameAr}`),
      fields: fields(before, after),
      baseVersion: await fingerprint(ctx, p),
    };
  },
  currentVersion: fingerprint,
  // The proposer is stopped by the rule itself
  approverBlocks: async (ctx, p, actorId) => ((await revisionRow(ctx.db, p))?.created_by === actorId ? ['wrote_ad'] : []),
  approvalChecks: AD_APPROVAL_CHECKS.map((key) => ({ key, label: AD_APPROVAL_CHECK_LABELS[key] })),
  async applyStatements(ctx, p, request) {
    const [row, revision] = await Promise.all([campaignOf(ctx, p), revisionRow(ctx.db, p)]);
    if (!revision) throw new Error('The version of the ad is gone');
    const at = ctx.now().toISOString();
    return {
      statements: [
        // Changed since it was read a moment ago (a stop, an edit): breaks the CHECK on revision, and nothing is applied
        ctx.db
          .prepare('UPDATE ad_campaigns SET revision = 0 WHERE id = ? AND NOT (revision = ? AND status = ? AND stopped_at IS ? AND deleted_at IS NULL)')
          .bind(p.campaignId, p.revision, row.status, row.stopped_at),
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

/** The steps of an approval in the campaign's own history too, where the request's page is not open. */
export async function writeAdHistory(reports: D1Database, e: WorkflowEvent, request: WorkflowRequestView): Promise<void> {
  // "Applied" follows its approval at once, and a comment is no step
  if (e.kind === 'applied' || e.kind === 'commented') return;
  const note = e.kind === 'proposed' ? request.reason : (request.steps[request.steps.length - 1]?.note ?? null);
  await writeAudit(reports, { kind: AD_CAMPAIGN_KIND, id: request.target.id, action: `ads.campaign-${e.kind}`, actorId: e.actor, details: { workflowRequest: e.requestId, note } }).catch((error) =>
    logger.error('[Ads] History write failed', { requestId: e.requestId, kind: e.kind, error: String(error) }),
  );
}
