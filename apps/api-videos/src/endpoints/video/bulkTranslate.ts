import { z } from 'zod';
import { BULK_TRANSLATE_FIELDS, BULK_TRANSLATE_JOB, BULK_TRANSLATE_LIMIT, BULK_TRANSLATE_ROWS, BULK_TRANSLATE_STATES, can, channelRoleOf } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { cancelJob, createJob, getJob, retryJob } from '../../lib/admin/jobs';
import { readCaptionSettings } from '../../lib/captions/jobs';
import { loadChannelRecord } from '../../lib/channelAccess';
import { inlineTranslateConfigured } from '../../lib/features';
import { featureOff } from '../../lib/features/off';
import { bulkTranslateRows, bulkTranslateRun, type BulkTranslateEnv, type BulkTranslateParams } from '../../lib/translate/bulk-translate';
import { sha256Hex } from '../../lib/translate/inline';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const jobId = z.string().regex(/^[a-f0-9]{64}$/);
const language = z.enum(['en', 'ar']);
const base = z.object({ channelId: id });
const bodySchema = z.discriminatedUnion('action', [
	base.extend({
		action: z.literal('start'),
		operationId: z.string().uuid().describe('The same id answers with the same run'),
		ids: z.array(id).min(1).max(BULK_TRANSLATE_LIMIT),
		from: language.describe('Translate from this language into the other'),
		fields: z.array(z.enum(BULK_TRANSLATE_FIELDS)).min(1).max(BULK_TRANSLATE_FIELDS.length).default(['title']),
		replace: z.boolean().default(false).describe('Also translate where the other language already has text'),
	}),
	base.extend({ action: z.literal('status'), jobId }),
	base.extend({ action: z.literal('rows'), jobId, ids: z.array(id).min(1).max(BULK_TRANSLATE_ROWS) }),
	base.extend({ action: z.literal('retry'), jobId }),
	base.extend({ action: z.literal('cancel'), jobId }),
]);
const state = z.enum(BULK_TRANSLATE_STATES);
const text = z.object({ source: z.string(), current: z.string(), translation: z.string() });
const run = z.object({
	id: jobId,
	status: z.enum(['working', 'done', 'failed', 'cancelled']),
	from: language,
	to: language,
	fields: z.array(z.enum(BULK_TRANSLATE_FIELDS)),
	replace: z.boolean(),
	items: z.array(z.object({ videoId: id, unavailable: z.literal(true).optional(), title: state.optional(), description: state.optional() })),
});

export class BulkTranslate extends AuthenticatedRoute {
	schema = {
		tags: ['Videos'],
		summary: "Translate many videos' titles or descriptions, to review",
		description:
			"`start` queues machine translations of each video's own title or description (`fields`) into its other language, English or Arabic; `status` has the state per video and `rows` the texts to review. Nothing is saved on the videos: send the reviewed texts to `PATCH /api/videos/bulk`. Quran inside {…} is kept as written; a text with Quran outside {…} is not translated (`quran`). Needs `video.edit` on the channel.",
		request: { body: { content: { 'application/json': { schema: bodySchema } } } },
		responses: {
			200: {
				description: 'The run, or the texts asked for',
				content: { 'application/json': { schema: z.object({
					success: z.literal(true),
					result: z.object({ run: run.optional(), rows: z.array(z.object({ videoId: id, name: z.object({ en: z.string(), ar: z.string() }), title: text.optional(), description: text.optional() })).optional() }),
				}) } },
			},
		},
	};

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = c.env as unknown as BulkTranslateEnv;
		const actorId = this.getUserId(c);
		const { channelId } = body;
		const channel = await loadChannelRecord(env as never, channelId);
		if (!channel || channel.isDeleted || !can(channelRoleOf(channel, actorId), 'video.edit')) return apiError(c, 403, 'forbidden');

		if (body.action === 'start') {
			if (!inlineTranslateConfigured(env as never, await readCaptionSettings(env as never))) return featureOff(c, 'inlineTranslate');
			const params: BulkTranslateParams = { ids: [...new Set(body.ids)], from: body.from, fields: BULK_TRANSLATE_FIELDS.filter((f) => body.fields.includes(f)), replace: body.replace };
			const job = await createJob(env, {
				id: await sha256Hex(JSON.stringify([BULK_TRANSLATE_JOB, channelId, actorId, body.operationId])),
				kind: BULK_TRANSLATE_JOB, targetKind: 'channel', targetId: channelId, actorId, params: { ...params },
			});
			return c.json({ success: true, result: { run: bulkTranslateRun(job) } });
		}

		const job = await getJob(env, body.jobId);
		if (!job || job.kind !== BULK_TRANSLATE_JOB || job.targetId !== channelId || job.actorId !== actorId) return apiError(c, 404, 'job_not_found');
		if (body.action === 'rows') return c.json({ success: true, result: { rows: await bulkTranslateRows(env, job, [...new Set(body.ids)]) } });
		const now = body.action === 'retry' ? await retryJob(env, job.id) : body.action === 'cancel' ? await cancelJob(env, job.id) : job;
		return c.json({ success: true, result: { run: bulkTranslateRun(now ?? job) } });
	}
}
