/**
 * People say that the check for women was wrong (lib/media/blur-corrections.ts; docs/features/blur-women.md §Corrections).
 * It changes nothing by itself: a person on the team looks at it. 404 `feature_off` while the switch is off.
 */
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { imagesOrigin } from '../../lib/brand';
import { CorrectionError, ownerState, requestCorrection, type CorrectionsEnv } from '../../lib/media/blur-corrections';
import { pictureAt } from '../../lib/media/picture-writes';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { privateAnswer } from '../../lib/private-answer';
import { videoReadAccess } from '../../lib/videoReadAccess';

const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const Want = z.enum(['show', 'blur']).describe('`show`: somebody is blurred by mistake. `blur`: a woman is not blurred');
const Address = z.string().min(1).max(2000).describe("The picture's address, as an answer gave it");
const REFUSED = { not_owner: [403, 'forbidden'], not_found: [404, 'not_found'], off: [404, 'feature_off'], too_many: [429, 'rate_limited'] } as const;

const correctionsEnv = (c: AppContext) => c.env as unknown as CorrectionsEnv;

export class BlurRequestAdd extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Blur requests'],
		summary: 'Say that somebody is blurred by mistake, or that a woman is not blurred',
		description: 'A person on the team looks at it; nothing changes until then. Asking again for the same changes nothing and is answered the same. Only the owner of a picture may say `show` about it. Five a day for each person.',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.discriminatedUnion('kind', [
							z.object({ kind: z.literal('video'), id: z.string().min(1).max(64), want: Want, atSeconds: z.number().min(0).max(1e6).optional().describe('With `blur`: where in the video she is seen') }),
							z.object({ kind: z.literal('picture'), url: Address, want: Want }),
						]),
					},
				},
			},
		},
		responses: {
			'200': { description: 'Kept', content: { 'application/json': { schema: z.object({ success: z.literal(true) }) } } },
			'403': { description: 'Only the owner of the picture may say that', content: Err },
			'404': { description: 'No such video or picture', content: Err },
			'409': { description: 'There is nothing to correct (`reason`: `nothing_to_correct`), or somebody decided about this picture already (`already_decided`)', content: Err },
			'429': { description: 'Five were sent in the last day', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = correctionsEnv(c);
		const userId = this.getUserId(c);
		privateAnswer(c);
		let subject: string | null;
		if (body.kind === 'video') {
			const video = await (await env.videos!.get(body.id))?.json<Parameters<typeof videoReadAccess>[1]>().catch(() => null);
			subject = (await videoReadAccess(c.env, video, userId)) ? body.id : null;
		} else subject = await pictureAt(env, body.url, imagesOrigin(c.env));
		if (!subject) return apiError(c, 404, 'not_found');
		const atMs = body.kind === 'video' && body.atSeconds !== undefined ? Math.round(body.atSeconds * 1000) : undefined;
		try {
			await requestCorrection(env, { kind: body.kind, subject, userId, want: body.want, atMs });
		} catch (error) {
			if (!(error instanceof CorrectionError)) throw error;
			const [status, code] = REFUSED[error.code as keyof typeof REFUSED] ?? [409, 'conflict'];
			return apiError(c, status, code, { reason: error.code });
		}
		return { success: true as const };
	}
}

export class BlurRequestStates extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Blur requests'],
		summary: "What to say under the caller's own pictures",
		description: '`blurred`: other people see it blurred, and the owner may ask for a correction. `asked`: a person is going to look at it. `corrected`: it is shown again, told for 14 days. `kept`: a person looked at it, and it stays blurred. Null: nothing to say, also for a picture that is not the caller\'s.',
		request: { body: { content: { 'application/json': { schema: z.object({ pictures: z.array(Address).min(1).max(10) }) } } } },
		responses: {
			'200': { description: 'In the order they were sent', content: { 'application/json': { schema: z.object({ success: z.literal(true), states: z.array(z.enum(['blurred', 'asked', 'corrected', 'kept']).nullable()) }) } } },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = correctionsEnv(c);
		const userId = this.getUserId(c);
		privateAnswer(c);
		const states = await Promise.all(body.pictures.map(async (url) => {
			const path = await pictureAt(env, url, imagesOrigin(c.env));
			return path && ownerState(env, path, userId);
		}));
		return { success: true as const, states };
	}
}
