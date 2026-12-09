/**
 * Channel design (wiki AUN-CHANNEL-DESIGN §3, §9, §12, §14).
 *
 *   GET  /api/channels/:id/design               public: the published design while the owner's tier includes it
 *   GET  /api/channels/:id/design/draft         Studio: draft, published, history, the newest publish, themes, entitlement
 *   PUT  /api/channels/:id/design/draft         Studio: save the draft (etag; 409 on a stale write)
 *   POST /api/channels/:id/design/publish       Studio: publish the draft the owner saw (202 + the job)
 *   POST /api/channels/:id/design/restore       Studio: publish a past version again (Undo publish, History › Restore)
 *   GET  /api/channels/:id/design/jobs/:jobId   Studio: one publish's state
 *   GET  /api/channels/:id/design/images        Studio: the channel's design image library
 *   POST /api/channels/:id/design/images        Studio: add an image (multipart `photo`, optional `alt`, `width`, `height`)
 *   DELETE /api/channels/:id/design/images/:imageId  Studio: remove an image
 *
 * Editing needs the 'channel.design' channel capability (owner and channel admins) and the owner's tier
 * (403 channel_design_not_in_tier); a draft can still be read without the tier, for the upgrade state.
 */
import { z } from 'zod';
import { ChannelDesignError, channelDesignSummary, type Channel, type PublishedChannelDesign } from '@al-ummah/shared-types';
import { AuthenticatedRoute, OptionalAuthRoute, type AppContext } from '../../base';
import { Str } from '../../lib/chanfana-params';
import { ResponseError } from '../../lib/types';
import { logger } from '../../lib/logger';
import { apiError } from '../../lib/api-error';
import { getJob } from '../../lib/admin/jobs';
import { DesignImageError, deleteDesignImage, listDesignImages, uploadDesignImage, type DesignImagesEnv } from '../../lib/channel-design/images';
import {
	CHANNEL_DESIGN_JOB, ChannelDesignAccessError, channelEntitled, enqueuePublish, jobView, publicDesign, readChannel, readDraft, readVersion,
	requireDesigner, saveDraft, studioView, toInput, validateDraft, type DesignEnv,
} from '../../lib/channel-design/service';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const params = z.object({ id: Str({ description: 'Channel ID' }) });
const anyJson = z.record(z.string(), z.unknown());
const ok = (schema: z.ZodTypeAny, description: string) => ({ description, content: { 'application/json': { schema } } });
const errors = {
	'400': ok(ResponseError, 'Invalid design'),
	'403': ok(ResponseError, 'Not allowed: not a designer of this channel, or channel_design_not_in_tier'),
	'404': ok(ResponseError, 'Channel not found'),
	'409': ok(ResponseError, 'The draft changed meanwhile (channel_design_conflict)'),
};

type DesignChannel = Channel & { design?: PublishedChannelDesign | null };

function fail(c: AppContext, error: unknown) {
	if (error instanceof ChannelDesignAccessError) return apiError(c, error.status, error.code, { error: error.code }, NO_STORE);
	if (error instanceof ChannelDesignError) return apiError(c, 400, 'invalid_channel_design', { error: 'invalid_channel_design', field: error.field, detail: error.detail ?? null }, NO_STORE);
	if (error instanceof DesignImageError) return apiError(c, error.status, error.code, { error: error.code, ...(error.detail ? { detail: error.detail } : {}) }, NO_STORE);
	throw error;
}

async function requireEntitled(env: DesignEnv, channel: Channel) {
	if (!(await channelEntitled(env, channel))) throw new ChannelDesignAccessError(403, 'channel_design_not_in_tier');
}

export class ChannelDesignFetch extends OptionalAuthRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Read a channel’s published design',
		description: 'The published design (theme, modes, colour tokens per mode, fonts, Home layout) while the owner’s tier includes channel design; otherwise design is null and pages use the platform default.',
		request: { params },
		responses: { '200': ok(z.object({ success: z.boolean(), result: z.object({ design: anyJson.nullable(), themeCss: z.string().nullable(), summary: anyJson.nullable() }) }), 'The design'), '404': errors['404'] },
	};

	async handle(c: AppContext) {
		const { params: p } = await this.getValidatedData<typeof this.schema>();
		const found = await readChannel(c.env as never, p.id);
		const channel = found?.channel as DesignChannel | undefined;
		if (!channel || channel.isHidden || (channel.isPrivate && channel.userId !== this.getUserId(c))) {
			return apiError(c, 404, 'channel_not_found', { error: 'Channel not found' });
		}
		const out = await publicDesign(c.env as never, channel);
		// Short: a publish or a tier change shows within a minute
		return c.json({ success: true, result: { ...out, summary: channelDesignSummary(out.design) } }, 200, { 'Cache-Control': channel.isPrivate ? 'private, no-store' : 'public, max-age=60' });
	}
}

export class ChannelDesignStudioFetch extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Read a channel’s design for Studio',
		description: 'The draft (or the published design, or the default), its etag, the published design, history, the newest publish job, the themes a channel may choose, and whether the owner’s tier includes channel design (with the Upgrade page’s mode).',
		request: { params },
		responses: { '200': ok(z.object({ success: z.boolean(), result: anyJson }), 'The Studio view'), '403': errors['403'], '404': errors['404'] },
	};

	async handle(c: AppContext) {
		try {
			const { params: p } = await this.getValidatedData<typeof this.schema>();
			const { channel } = await requireDesigner(c.env as never, p.id, this.getUserId(c));
			return c.json({ success: true, result: await studioView(c.env as never, channel as DesignChannel) }, 200, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

const DraftBody = z.object({
	draft: anyJson,
	/** The etag the draft was read at; null when there was no draft yet */
	etag: z.string().max(200).nullable(),
});

export class ChannelDesignDraftSave extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Save a channel’s design draft',
		description: 'Validates and stores the draft. Send the etag it was read at (null for the first draft); a stale etag is 409 channel_design_conflict.',
		request: { params, body: { content: { 'application/json': { schema: DraftBody } } } },
		responses: { '200': ok(z.object({ success: z.boolean(), result: z.object({ draft: anyJson, etag: z.string() }) }), 'Saved'), ...errors },
	};

	async handle(c: AppContext) {
		try {
			const { params: p, body } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv;
			const { channel } = await requireDesigner(env, p.id, this.getUserId(c));
			await requireEntitled(env, channel);
			const draft = await validateDraft(env, channel.id, body.draft);
			const etag = await saveDraft(env, channel.id, draft, body.etag);
			return c.json({ success: true, result: { draft, etag } }, 200, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

const PublishBody = z.object({
	/** The draft's etag when Publish was pressed: the draft published is exactly the one the owner saw */
	etag: z.string().min(1).max(200),
	idempotencyKey: z.string().min(8).max(100),
});

export class ChannelDesignPublish extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Publish a channel’s design draft',
		description: 'Queues a publish of the stored draft at the given etag (409 if it changed). Idempotent on idempotencyKey. Answers 202 with the job; Studio follows it with GET …/design/jobs/:jobId.',
		request: { params, body: { content: { 'application/json': { schema: PublishBody } } } },
		responses: { '202': ok(z.object({ success: z.boolean(), result: z.object({ job: anyJson }) }), 'Queued'), ...errors },
	};

	async handle(c: AppContext) {
		try {
			const { params: p, body } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv;
			const userId = this.getUserId(c);
			const { channel } = await requireDesigner(env, p.id, userId);
			await requireEntitled(env, channel);
			const stored = await readDraft(env, channel.id);
			if (!stored || stored.etag !== body.etag) throw new ChannelDesignAccessError(409, 'channel_design_conflict');
			const input = await validateDraft(env, channel.id, stored.draft);
			const job = await enqueuePublish(env, channel.id, userId, input, body.idempotencyKey);
			logger.info('[ChannelDesign] Publish queued', { channelId: channel.id, jobId: job.id });
			return c.json({ success: true, result: { job: jobView(job) } }, 202, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

const RestoreBody = z.object({ version: z.number().int().min(1), idempotencyKey: z.string().min(8).max(100) });

export class ChannelDesignRestore extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Publish a past version of a channel’s design again',
		description: 'Undo publish and History › Restore: queues a publish of that version as the next version. 202 with the job.',
		request: { params, body: { content: { 'application/json': { schema: RestoreBody } } } },
		responses: { '202': ok(z.object({ success: z.boolean(), result: z.object({ job: anyJson }) }), 'Queued'), ...errors },
	};

	async handle(c: AppContext) {
		try {
			const { params: p, body } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv;
			const userId = this.getUserId(c);
			const { channel } = await requireDesigner(env, p.id, userId);
			await requireEntitled(env, channel);
			const past = await readVersion(env, channel.id, body.version);
			if (!past) return apiError(c, 404, 'channel_design_version_not_found', { error: 'channel_design_version_not_found' }, NO_STORE);
			const job = await enqueuePublish(env, channel.id, userId, toInput(past), body.idempotencyKey);
			return c.json({ success: true, result: { job: jobView(job) } }, 202, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

export class ChannelDesignJobFetch extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Read one publish of a channel’s design',
		request: { params: params.extend({ jobId: Str({ description: 'Job ID' }) }) },
		responses: { '200': ok(z.object({ success: z.boolean(), result: z.object({ job: anyJson }) }), 'The job'), '403': errors['403'], '404': errors['404'] },
	};

	async handle(c: AppContext) {
		try {
			const { params: p } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv;
			await requireDesigner(env, p.id, this.getUserId(c));
			const job = await getJob(env, p.jobId);
			if (!job || job.kind !== CHANNEL_DESIGN_JOB || job.targetId !== p.id) return apiError(c, 404, 'job_not_found', { error: 'Job not found' }, NO_STORE);
			return c.json({ success: true, result: { job: jobView(job) } }, 200, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

// ── The design image library (v2) ─────────────────────────────────────────

/** The review id is internal (it matches the check's result to the image). */
const withoutReview = <T extends { reviewId?: unknown }>({ reviewId: _reviewId, ...image }: T) => image;

export class ChannelDesignImagesFetch extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'List a channel’s design images',
		description: 'The images the channel’s design may use (page background, Home tab image blocks), with their check status.',
		request: { params },
		responses: { '200': ok(z.object({ success: z.boolean(), result: z.object({ images: z.array(anyJson) }) }), 'The images'), '403': errors['403'], '404': errors['404'] },
	};

	async handle(c: AppContext) {
		try {
			const { params: p } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv;
			const { channel } = await requireDesigner(env, p.id, this.getUserId(c));
			await requireEntitled(env, channel);
			const images = (await listDesignImages(env, channel.id)).map(withoutReview);
			return c.json({ success: true, result: { images } }, 200, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

const intField = (v: unknown): number | undefined => {
	const n = typeof v === 'string' && /^\d{1,5}$/.test(v) ? Number(v) : undefined;
	return n && n > 0 ? n : undefined;
};

export class ChannelDesignImageUpload extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Add an image to a channel’s design images',
		description: 'Multipart: `photo` (JPEG, PNG or WebP, up to 5 MB), optional `alt`, `width`, `height`. A channel keeps up to 24 (400 channel_design_image_limit). The image is checked like a channel banner; until it is clean it is pending and visitors don’t see it.',
		request: { params },
		responses: {
			'201': ok(z.object({ success: z.boolean(), result: z.object({ image: anyJson }) }), 'Added'),
			'400': ok(ResponseError, 'invalid_channel_design_image (type or size) or channel_design_image_limit'),
			'403': errors['403'],
			'404': errors['404'],
		},
	};

	async handle(c: AppContext) {
		try {
			const { params: p } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv & DesignImagesEnv;
			const userId = this.getUserId(c);
			const { channel } = await requireDesigner(env, p.id, userId);
			await requireEntitled(env, channel);
			const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
			const file = form.photo;
			if (!(file instanceof File)) throw new DesignImageError(400, 'invalid_channel_design_image', 'photo');
			const image = await uploadDesignImage(env, channel, userId, file, {
				alt: typeof form.alt === 'string' ? form.alt : undefined,
				width: intField(form.width),
				height: intField(form.height),
			});
			return c.json({ success: true, result: { image: withoutReview(image) } }, 201, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}

export class ChannelDesignImageDelete extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: 'Remove an image from a channel’s design images',
		description: 'Removes it from the library and deletes its file. A published design that names it stops showing it once published again; a draft naming it can’t be published.',
		request: { params: params.extend({ imageId: Str({ description: 'Image ID' }) }) },
		responses: { '200': ok(z.object({ success: z.boolean(), result: z.object({ deleted: z.string() }) }), 'Removed'), '403': errors['403'], '404': errors['404'] },
	};

	async handle(c: AppContext) {
		try {
			const { params: p } = await this.getValidatedData<typeof this.schema>();
			const env = c.env as unknown as DesignEnv & DesignImagesEnv;
			const { channel } = await requireDesigner(env, p.id, this.getUserId(c));
			await requireEntitled(env, channel);
			await deleteDesignImage(env, channel.id, p.imageId);
			return c.json({ success: true, result: { deleted: p.imageId } }, 200, NO_STORE);
		} catch (error) {
			return fail(c, error);
		}
	}
}
