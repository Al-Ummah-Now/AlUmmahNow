/**
 * The owner of a picture or video says that the check for women was wrong; viewers have no way to (lib/media/blur-corrections.ts; docs/features/blur-women.md §Corrections).
 * It changes nothing by itself: a person on the team looks at it. 404 `feature_off` while the switch is off.
 */
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { imagesOrigin } from '../../lib/brand';
import { readStream } from '../../lib/live/streams';
import { maySeeStream } from '../../lib/live/visible';
import { CorrectionError, ownerState, requestCorrection, videoOfPicture, type CorrectionsEnv, type Kind } from '../../lib/media/blur-corrections';
import { videoOfFrame } from '../../lib/media/blur-guard';
import { pictureAt } from '../../lib/media/picture-writes';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { privateAnswer } from '../../lib/private-answer';
import { loadVideoRecord, videoReadAccess } from '../../lib/videoReadAccess';

const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const Want = z.enum(['show', 'blur']).describe('`show`: somebody is blurred by mistake. `blur`: a woman is not blurred');
const Address = z.string().min(1).max(2000).describe("The picture's address, as an answer gave it");
const REFUSED = { not_owner: [403, 'forbidden'], not_found: [404, 'not_found'], off: [404, 'feature_off'], too_many: [429, 'blur_requests_used_up'], nothing_to_correct: [409, 'nothing_to_correct'], already_decided: [409, 'picture_stays_blurred'] } as const;

const correctionsEnv = (c: AppContext) => c.env as unknown as CorrectionsEnv;
/** What an address shows. A video's automatic cover is a frame of it, with no check of its own: what is said of it is said of the video */
async function shownAt(c: AppContext, url: string): Promise<{ kind: Kind; subject: string } | null> {
	const path = await pictureAt(correctionsEnv(c), url, imagesOrigin(c.env));
	if (path) return { kind: 'picture', subject: path };
	const video = await videoOfFrame(correctionsEnv(c), url);
	return video ? { kind: 'video', subject: video } : null;
}

export class BlurRequestAdd extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Blur requests'],
		summary: 'Say that somebody is blurred by mistake in your own picture or video, or that a woman is not blurred',
		description: 'A person on the team looks at it; nothing changes until then. Asking again for the same changes nothing and is answered the same; in a video each place where a woman is not blurred is kept, those within five seconds as one. Only the owner of the picture or video may ask; the owner of a video may ask about its cover, and an automatic one is asked about as the video it is a frame of. Five a day for each person.',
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
			'403': { description: 'Only the owner of the picture or video may ask', content: Err },
			'404': { description: 'No such video or picture, or a video that was never encoded here, so that it is neither checked nor blurred', content: Err },
			'409': { description: 'There is nothing to correct (`nothing_to_correct`), or a person looked at this picture after its owner had asked, and it stays blurred (`picture_stays_blurred`)', content: Err },
			'429': { description: 'Five were sent in the last day (`blur_requests_used_up`)', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const env = correctionsEnv(c);
		const userId = this.getUserId(c);
		privateAnswer(c);
		let shown = body.kind === 'video' ? { kind: body.kind, subject: body.id } : await shownAt(c, body.url);
		// A cover is there for who may watch its video or live stream
		const ofVideo = shown && (shown.kind === 'video' ? shown.subject : videoOfPicture(shown.subject));
		if (ofVideo) {
			const video = await loadVideoRecord<Parameters<typeof videoReadAccess>[1]>(env, ofVideo);
			const stream = video ? null : await readStream(c.env as never, ofVideo);
			if (!(video ? await videoReadAccess(c.env, video, userId) : await maySeeStream(c.env, stream, userId))) shown = null;
		}
		if (!shown) return apiError(c, 404, 'not_found');
		const atMs = body.kind === 'video' && body.atSeconds !== undefined ? Math.round(body.atSeconds * 1000) : undefined;
		try {
			await requestCorrection(env, { ...shown, userId, want: body.want, atMs });
		} catch (error) {
			if (!(error instanceof CorrectionError)) throw error;
			const [status, code] = REFUSED[error.code as keyof typeof REFUSED] ?? [409, 'conflict'];
			return apiError(c, status, code);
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
		// Each picture once, however often and by whichever address it was sent
		const once = <K, V>(work: (key: K) => Promise<V>, known = new Map<K, Promise<V>>()) => (key: K) => known.get(key) ?? known.set(key, work(key)).get(key)!;
		const ofPicture = once((path: string) => ownerState(env, path, userId));
		const ofVideo = once((id: string) => ownerState(env, id, userId, undefined, 'video'));
		const stateOf = once(async (url: string) => {
			const shown = await shownAt(c, url);
			return shown && (shown.kind === 'video' ? ofVideo : ofPicture)(shown.subject);
		});
		return { success: true as const, states: await Promise.all(body.pictures.map(stateOf)) };
	}
}
