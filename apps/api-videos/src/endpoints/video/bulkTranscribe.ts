import { z } from 'zod';
import {
	BULK_TRANSCRIBE_AUTO, BULK_TRANSCRIBE_SELECTION, BULK_TRANSCRIBE_STATES, CAPTION_JOB_ERRORS, CAPTION_LANGUAGE_CODES, can, channelRoleOf,
} from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import {
	bulkTranscribePayer, bulkTranscribeRun, findBulkTranscribe, previewBulkTranscribe, retryBulkTranscribe, startBulkTranscribe,
	type BulkTranscribeActor, type BulkTranscribeEnv,
} from '../../lib/captions/bulk-transcribe';
import { loadChannelRecord } from '../../lib/channelAccess';
import { captionFeatureFor } from '../../lib/features';
import { featureOff } from '../../lib/features/off';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { healRows, rebuilding } from '../channel/channelContent';
import { Usage } from '../captions/captionJobs';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const jobId = z.string().regex(/^[a-f0-9]{64}$/);
const base = z.object({ channelId: id });
/** Where a preview page ended: the last video's creation time and id */
export const bulkTranscribeCursor = z.string().regex(/^\d{1,15}_[A-Za-z0-9_-]{1,128}$/);
const videoIds = z.array(id).min(1).max(BULK_TRANSCRIBE_SELECTION).optional().describe('Only these videos; omitted: every video of the channel');
export const bulkTranscribeStart = z.object({
	operationId: z.string().uuid().describe('Chosen by the client: the same start sent twice is one run'),
	language: z.enum([BULK_TRANSCRIBE_AUTO, ...CAPTION_LANGUAGE_CODES] as [string, ...string[]]).describe('`auto` detects the language of each video from its own speech'),
	videoIds,
});
const bodySchema = z.discriminatedUnion('action', [
	base.extend({ action: z.literal('preview'), cursor: bulkTranscribeCursor.optional(), videoIds }),
	base.extend({ action: z.literal('start') }).extend(bulkTranscribeStart.shape),
	base.extend({ action: z.literal('status'), jobId: jobId.optional().describe("Omitted: the channel's run at work, or its last one"), offset: z.number().int().nonnegative().optional() }),
	base.extend({ action: z.literal('retry'), jobId }),
]);
const titles = { titleLocalized: z.record(z.string(), z.string()).optional() };
const Preview = z.object({
	usage: Usage.describe("The channel owner's caption minutes"),
	items: z.array(z.object({ videoId: id, title: z.string(), ...titles, durationSeconds: z.number(), minutes: z.number().int(), isShort: z.boolean() })),
	notReady: z.number().int().describe('Videos of this page without captions that cannot be transcribed yet'),
	captioned: z.number().int().describe('Videos of this page left out: they have captions or a draft'),
	inProgress: z.number().int().describe('Videos of this page left out: a transcription is at work on them'),
	checked: z.number().int(),
	nextCursor: z.string().nullable(),
	indexComplete: z.boolean(),
});
const Run = z.object({
	id: jobId,
	status: z.enum(['queued', 'running', 'retrying', 'failed', 'succeeded', 'cancelled']),
	createdAt: z.string(),
	language: z.string(),
	checking: z.boolean().describe('The run has not been through the whole channel: `total` is what it found so far'),
	total: z.number().int(),
	counts: z.object(Object.fromEntries(BULK_TRANSCRIBE_STATES.map((state) => [state, z.number().int()])) as Record<(typeof BULK_TRANSCRIBE_STATES)[number], z.ZodNumber>),
	active: z.boolean().describe('Something is still waiting or being transcribed'),
	retryable: z.number().int().describe('Videos `retry` would start again'),
	items: z.array(z.object({ videoId: id, title: z.string().nullable(), ...titles, state: z.enum(BULK_TRANSCRIBE_STATES), language: z.string().nullable(), error: z.enum(CAPTION_JOB_ERRORS).nullable() })),
	nextOffset: z.number().int().nullable(),
});

export class BulkTranscribe extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Captions'],
		summary: 'Transcribe the videos of a channel that have no captions',
		description:
			'`preview` lists, page by page, the videos with no caption track, no draft and no caption job at work, with the minutes each takes and the minutes left. ' +
			'`start` queues one run that goes through the whole channel (or `videoIds`) and starts an ordinary transcription for each such video that fits; while a run is at work on the channel it returns that run. ' +
			'`status` gives every video\'s live state; `retry` starts the failed ones again, and goes on with the channel when the run ended before it was through. Needs a channel role that may edit videos. 404 `feature_off` while transcription is off for the channel.',
		request: { body: { content: { 'application/json': { schema: bodySchema } } } },
		responses: { 200: { description: 'The preview page, or the run (null when the channel has had none)', content: { 'application/json': {
			schema: z.object({ success: z.literal(true), result: z.object({ preview: Preview.optional(), run: Run.nullable().optional(), existing: z.boolean().optional() }) }),
		} } } },
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = c.env as unknown as BulkTranscribeEnv;
		const { channelId } = body;
		const actorId = this.getUserId(c) as string;
		const channel = await loadChannelRecord(env as never, channelId);
		if (!channel || channel.isDeleted || !can(channelRoleOf(channel, actorId), 'video.edit')) return apiError(c, 403, 'forbidden');
		const roles = (c.get('auth' as never) as { payload?: { roles?: string[] } } | undefined)?.payload?.roles;
		const who: BulkTranscribeActor = { actorId, roles };
		if (!(await captionFeatureFor(c.env as never, 'transcribe', bulkTranscribePayer(channel, who)))) return featureOff(c, 'captionsTranscribe');

		if (body.action === 'preview') {
			// Videos the index has not caught up with would be missing from the list
			const ready = body.cursor ? true : await healRows(c, channelId);
			const preview = await previewBulkTranscribe(env, { ...channel, id: channelId }, who, body.cursor, body.videoIds);
			return preview ? c.json({ success: true, result: { preview: { ...preview, indexComplete: preview.indexComplete && ready } } }) : rebuilding(c);
		}
		if (body.action === 'start') {
			const { job, existing } = await startBulkTranscribe(env, channelId, who, body);
			return c.json({ success: true, result: { run: await bulkTranscribeRun(env, job), existing } });
		}
		const job = await findBulkTranscribe(env, channelId, body.jobId);
		if (body.action === 'status') {
			if (!job && body.jobId) return apiError(c, 404, 'job_not_found');
			return c.json({ success: true, result: { run: job ? await bulkTranscribeRun(env, job, body.offset) : null } });
		}
		if (!job) return apiError(c, 404, 'job_not_found');
		const out = await retryBulkTranscribe(env, job, who);
		return c.json({ success: true, result: { run: await bulkTranscribeRun(env, out.job), existing: out.existing } });
	}
}
