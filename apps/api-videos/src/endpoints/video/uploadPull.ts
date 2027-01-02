/**
 * POST /api/videos/upload/pull (wiki AUN-AGENTS §6.3): a video from a direct HTTPS link, for
 * agents and the `aun` CLI (`aun_pull_video_from_url`, `aun videos pull <url>`).
 *
 *   1. the agentAccess switch, and the caller may use agents (an agent token passed the gate);
 *   2. the link is checked (lib/agents/pull-preflight.ts, a few seconds at most);
 *   3. the upload starts like any other (initiateUpload): the tier gate and session limits
 *      (UPLOAD_SESSION_PATHS), channel roles, categories, review and moderation all apply;
 *   4. the copy is queued (lib/agents/pull.ts). The answer is 202 with the video id; the upload
 *      status (GET /api/videos/:id/upload-status) follows it.
 *
 * Retrying the same link to the same channel reuses its unfinished video (the file claim).
 */
import { newTagsText } from '../../lib/tagInput';
import { z } from 'zod';
import { VIDEO_VISIBILITIES, CATEGORY_SLUG_PATTERN, tierUploadLimits } from '@al-ummah/shared-types';
import type { ResolvedCreator } from '../../lib/creatorTiers';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { uploadIdentity } from '../../lib/channelAccess';
import { featureOff } from '../../lib/features/off';
import { logger } from '../../lib/logger';
import { videoTitleMap, videoTitleText } from '../../lib/videoTitle';
import { ResponseError } from '../../lib/types';
import { agentOf } from '../../lib/agents/gate';
import { resolveAgentCallerAccess } from '../../lib/agents/access';
import { preflightPull, PULL_MAX_BYTES, PULL_MAX_URL_LENGTH, type PreflightDeps } from '../../lib/agents/pull-preflight';
import { createPullJob, enqueuePull, type PullEnv } from '../../lib/agents/pull';
import { readFeatureSwitches, type SwitchesEnv } from '@al-ummah/shared-types';
import { initiateUpload, type InitiateBody } from './uploadInitiate';
import { aboutText, perLanguage } from '../../lib/textLimits';
import { defaultUploadVisibility } from '../../lib/agents/upload-defaults';

export const PullBodySchema = z
	.object({
		url: z.string().min(9).max(PULL_MAX_URL_LENGTH).describe('A direct HTTPS link to the video file (MP4, MOV, M4V, WebM, MKV, AVI, WMV or FLV)'),
		title: z.string().min(1).pipe(videoTitleText()).describe('Video title'),
		description: aboutText().optional(),
		visibility: z.enum(VIDEO_VISIBILITIES).optional().describe('public | unlisted | private; left out, the channel’s upload default'),
		isDraft: z.boolean().optional(),
		tags: newTagsText().optional(),
		titleLocalized: videoTitleMap().optional(),
		descriptionLocalized: perLanguage(aboutText()).optional(),
		category: z.string().regex(CATEGORY_SLUG_PATTERN).optional(),
		format: z.enum(['short', 'video', 'auto']).optional(),
	})
	.strict();
export type PullBody = z.infer<typeof PullBodySchema>;

/** Test seam: the link checks' network (production uses fetch and DNS over HTTPS). */
// tenant-safe: set by tests only
let preflightDeps: PreflightDeps | undefined;
export function setPullPreflightDeps(deps: PreflightDeps | undefined): void {
	preflightDeps = deps;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function agentsAllowed(c: AppContext, userId: string, roles: string[] | null): Promise<'ok' | 'off' | 'denied' | 'unavailable'> {
	if (agentOf(c)) return 'ok'; // the gate checked the switch and the caller
	const env = c.env as unknown as SwitchesEnv & { SEARCH_DB?: D1Database };
	if (!env.SEARCH_DB) return 'unavailable';
	try {
		const { effective } = await readFeatureSwitches(env);
		if (!effective.agentAccess) return 'off';
		return (await resolveAgentCallerAccess(env.SEARCH_DB, userId, roles)).allowed ? 'ok' : 'denied';
	} catch {
		return 'unavailable';
	}
}

export class UploadPullEndpoint extends AuthenticatedRoute {
	schema = {
		tags: ['Videos'],
		summary: 'Upload a video from a link',
		description:
			'🔒 **Authentication Required** (agent access). Starts an upload from a direct HTTPS link: the link is checked, then the file is copied in the background and processed like any upload. Counts as one upload session.',
		request: {
			body: { content: { 'application/json': { schema: PullBodySchema } } },
			headers: z.object({ channelId: z.string().optional().nullable() }),
		},
		responses: {
			'202': {
				description: 'The pull is queued; follow GET /api/videos/{id}/upload-status',
				content: {
					'application/json': {
						schema: z.object({
							success: z.boolean(),
							result: z.object({ videoId: z.string(), status: z.literal('pulling'), bytes: z.number(), reused: z.boolean().optional() }),
						}),
					},
				},
			},
			'400': { description: 'Not a valid HTTPS link (invalid_request)', content: { 'application/json': { schema: ResponseError } } },
			'404': { description: 'Agent access is off (feature_off)', content: { 'application/json': { schema: ResponseError } } },
			'403': { description: 'No agent access (agent_access_denied), or no uploads on the tier', content: { 'application/json': { schema: ResponseError } } },
			'422': {
				description: 'The link can’t be used: pull_source_404, pull_source_unreachable, pull_source_too_large, pull_source_bad_format',
				content: { 'application/json': { schema: ResponseError } },
			},
			'429': { description: 'Upload or agent limits reached', content: { 'application/json': { schema: ResponseError } } },
			'504': { description: 'The link did not answer in time (pull_timeout)', content: { 'application/json': { schema: ResponseError } } },
		},
	};

	async handle(c: AppContext) {
		const userId = this.getUserId(c);
		const { body } = await this.getValidatedData<typeof this.schema>();
		const roles = (this.getAuth(c).payload as { roles?: string[] } | undefined)?.roles ?? null;
		const allowed = await agentsAllowed(c, userId, roles);
		if (allowed === 'off') return featureOff(c, 'agentAccess');
		if (allowed === 'denied') return apiError(c, 403, 'agent_access_denied');
		if (allowed === 'unavailable') return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5' });

		// The file may be no bigger than the plan allows (#1429), nor than a pull takes
		const tierMax = tierUploadLimits((c.get('creatorTier' as never) as ResolvedCreator | undefined)?.tier).maxFileBytes;
		const checked = await preflightPull(body.url, { ...preflightDeps, maxBytes: Math.min(preflightDeps?.maxBytes ?? PULL_MAX_BYTES, tierMax ?? PULL_MAX_BYTES) });
		if ('problem' in checked) {
			if (checked.problem === 'invalid_url') return apiError(c, 400, 'invalid_request', { error: 'url must be a direct HTTPS link' });
			return apiError(c, checked.problem === 'pull_timeout' ? 504 : 422, checked.problem, undefined, { 'Cache-Control': 'no-store' });
		}

		const channelId = c.req.header('channelId') || userId;
		// Left out, the visibility is the caller's default upload template's, as Studio pre-fills it (AGT-D7)
		const visibility =
			body.visibility ??
			(body.isDraft ? undefined : await defaultUploadVisibility((c.env as unknown as { 'upload-defaults'?: R2Bucket })['upload-defaults'], userId, channelId).catch(() => undefined));
		const hash = await sha256Hex(`pull:${channelId}:${checked.url}`);
		const input = {
			title: body.title,
			description: body.description,
			fileSize: checked.bytes,
			mimeType: checked.mimeType,
			...(visibility ? { visibility } : {}),
			...(body.isDraft !== undefined ? { isDraft: body.isDraft } : {}),
			...(body.tags ? { tags: body.tags } : {}),
			...(body.titleLocalized ? { titleLocalized: body.titleLocalized } : {}),
			...(body.descriptionLocalized ? { descriptionLocalized: body.descriptionLocalized } : {}),
			...(body.category ? { category: body.category } : {}),
			...(body.format ? { format: body.format } : {}),
			// The link is the file: the same link again reuses its unfinished video
			fingerprint: { name: `pull-${hash.slice(0, 16)}`, size: checked.bytes, lastModified: 0, hash },
		} as InitiateBody;
		const started = await initiateUpload(c, { userId, roles, channelId, ...uploadIdentity(c, userId) }, input);
		if (!started.ok) return started;
		const payload = (await started.clone().json().catch(() => null)) as { result?: { videoId?: string; reused?: boolean } } | null;
		const videoId = payload?.result?.videoId;
		if (!videoId) {
			logger.error('[Pull] Initiate answered without a video', { status: started.status });
			return apiError(c, 500, 'internal_error');
		}
		const env = c.env as unknown as PullEnv;
		try {
			await createPullJob(env, { videoId, userId, channelId, clientId: agentOf(c)?.clientId ?? null, url: checked.url, bytes: checked.bytes });
			await enqueuePull(env, videoId);
		} catch (error) {
			// The video exists but nothing copies it: the stalled-upload sweep flags it (and refunds the session)
			logger.error('[Pull] Could not queue the pull', { videoId, error: error instanceof Error ? error.message : String(error) });
			return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '30' });
		}
		logger.info('[Pull] Queued', { videoId, bytes: checked.bytes, host: new URL(checked.url).hostname, reused: payload?.result?.reused === true });
		// The session middleware reads `reused` from this answer to give a reused upload's session back
		return c.json(
			{ success: true, result: { videoId, status: 'pulling' as const, bytes: checked.bytes, ...(payload?.result?.reused ? { reused: true } : {}) } },
			202,
		);
	}
}
