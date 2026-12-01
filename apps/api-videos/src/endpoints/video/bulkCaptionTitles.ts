import { z } from 'zod';
import { BULK_CAPTION_TITLE_LIMIT, CAPTION_TITLE_PREVIEW_BATCH, can, channelRoleOf } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { loadChannelRecord } from '../../lib/channelAccess';
import { createJob, getJob, retryJob } from '../../lib/admin/jobs';
import {
	CAPTION_TITLE_JOB, captionTitleJobView, previewCaptionTitles, undoCaptionTitle,
	type BulkCaptionTitleEnv, type BulkCaptionTitleParams,
} from '../../lib/translate/bulk-caption-titles';
import { sha256Hex } from '../../lib/translate/inline';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const operationId = z.string().uuid();
const base = z.object({ channelId: id });
const bodySchema = z.discriminatedUnion('action', [
	base.extend({ action: z.literal('preview'), ids: z.array(id).min(1).max(CAPTION_TITLE_PREVIEW_BATCH) }),
	base.extend({ action: z.literal('apply'), operationId, items: z.array(z.object({
		videoId: id, review: digest.optional(), overwrite: z.literal(true).optional(),
	})).min(1).max(BULK_CAPTION_TITLE_LIMIT) }),
	base.extend({ action: z.literal('status'), jobId: digest }),
	base.extend({ action: z.literal('retry'), jobId: digest, operationId }),
	base.extend({ action: z.literal('undo'), jobId: digest, videoId: id }),
]);
const pair = z.object({ en: z.string().optional(), ar: z.string().optional() });
const preview = z.union([
	z.object({ videoId: id, status: z.literal('ready'), current: pair, suggestion: pair, handSet: z.boolean(), review: digest }),
	z.object({ videoId: id, status: z.enum(['no_suggestion', 'unavailable', 'failed']) }),
]);
const jobView = z.object({
	id: digest,
	replacementId: digest,
	status: z.enum(['queued', 'running', 'retrying', 'failed', 'succeeded', 'cancelled']),
	total: z.number().int(),
	items: z.array(z.object({ videoId: id, status: z.enum(['replaced', 'no_suggestion', 'changed', 'unavailable', 'failed']) })),
});

export class BulkCaptionTitles extends AuthenticatedRoute {
	schema = {
		tags: ['Videos'],
		summary: 'Review, replace or undo stored caption titles in Studio',
		request: { body: { content: { 'application/json': { schema: bodySchema } } } },
		responses: { 200: { description: 'Preview or progress of a confirmed replacement', content: { 'application/json': {
			schema: z.object({ success: z.literal(true), result: z.object({ preview: z.array(preview).optional(), job: jobView.optional(), undone: z.literal(true).optional() }) }),
		} } } },
	};

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = c.env as unknown as BulkCaptionTitleEnv;
		const actorId = this.getUserId(c);
		const { channelId } = body;
		const channel = await loadChannelRecord(env as never, channelId);
		if (!channel || channel.isDeleted || !can(channelRoleOf(channel, actorId), 'video.edit')) return apiError(c, 403, 'forbidden');

		const start = async (op: string, params: BulkCaptionTitleParams) => {
			const jobId = await sha256Hex(JSON.stringify([CAPTION_TITLE_JOB, channelId, actorId, op]));
			const job = await createJob(env, { id: jobId, kind: CAPTION_TITLE_JOB, targetKind: 'channel', targetId: channelId, actorId, params: { ...params } });
			return c.json({ success: true, result: { job: captionTitleJobView(job) } });
		};
		if (body.action === 'preview') {
			return c.json({ success: true, result: { preview: await previewCaptionTitles(env, channelId, actorId, [...new Set(body.ids)]) } });
		}
		if (body.action === 'apply') {
			const items = [...new Map(body.items.map((item) => [item.videoId, item])).values()];
			return start(body.operationId, { items });
		}
		const job = await getJob(env, body.jobId);
		if (!job || job.kind !== CAPTION_TITLE_JOB || job.targetId !== channelId || job.actorId !== actorId) return apiError(c, 404, 'job_not_found');
		const view = captionTitleJobView(job);
		if (body.action === 'status') return c.json({ success: true, result: { job: view } });
		if (body.action === 'undo') {
			const undone = await undoCaptionTitle(env, channelId, actorId, view.replacementId, body.videoId);
			if (undone === 'unavailable') return apiError(c, 404, 'video_not_found');
			if (undone === 'changed') return apiError(c, 409, 'title_changed');
			return c.json({ success: true, result: { undone: true } });
		}
		if (job.status === 'failed' || job.status === 'cancelled') {
			const retry = await retryJob(env, job.id, { allowCancelled: true });
			return c.json({ success: true, result: { job: captionTitleJobView(retry ?? job) } });
		}
		if (job.status !== 'succeeded') return c.json({ success: true, result: { job: view } });
		const failed = new Set(view.items.filter((item) => item.status === 'failed').map((item) => item.videoId));
		const items = (job.params as unknown as BulkCaptionTitleParams).items.filter((item) => failed.has(item.videoId));
		if (!items.length) return c.json({ success: true, result: { job: view } });
		return start(body.operationId, { items, replacementId: view.replacementId, prior: view.items.filter((item) => item.status !== 'failed') });
	}
}
