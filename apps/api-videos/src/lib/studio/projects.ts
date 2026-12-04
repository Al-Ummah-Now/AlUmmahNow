import {
	makeStudioProject, studioEdlSchema, studioExportFailureKey, studioExportFileKey, studioExportHeartbeatKey, studioExportLogoKey, studioExportSpecKey,
	STUDIO_EXPORT_HEARTBEAT_MS, STUDIO_EXPORT_MAX_DURATION_MS, STUDIO_EXPORT_MAX_FPS, studioExportSpecSchema, visibleStudioTitles,
	type StudioEdl, type StudioExportSpec, type StudioRenderJob, type VideoObject,
} from '@al-ummah/shared-types';
import type { MediaVideo } from '../media/r2-delivery';
import { assetKey, DEFAULT_BRAND_KIT, readBrandKit } from './brandKit';

type ProjectState = { revision: string | null; project: StudioEdl };
type StoredProject = ProjectState & { revision: string };
const projectKey = (videoId: string) => `studio-edits/${videoId}/project.json`;
const json = { httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } };
const MAX_DRAFT_BYTES = 100 * 1024;
const EXPORT_CLAIM_MS = 15 * 60 * 1000;

export class StudioProjectError extends Error {
	constructor(readonly status: 400 | 404 | 409 | 422 | 503, readonly code: string) {
		super(code);
	}
}

function fullSourceProject(video: VideoObject): StudioEdl {
	const facts = (video as VideoObject & MediaVideo).r2?.result?.source;
	const seconds = facts?.durationSeconds || video.duration;
	if (!seconds || !Number.isFinite(seconds) || video.isDeleted || video.isLive ||
		(video.uploadStatus && video.uploadStatus !== 'ready')) {
		throw new StudioProjectError(422, 'source_not_ready');
	}
	const width = facts?.width || video.width || 1280;
	const height = facts?.height || video.height || 720;
	const scale = Math.min(1, 3840 / Math.max(width, height));
	const even = (value: number) => Math.max(2, Math.round(value * scale / 2) * 2);
	return makeStudioProject(video.id, video.title, Math.round(seconds * 1000), { width: even(width), height: even(height) },
		Date.parse(video.dateCreated ?? '') || 0);
}

/** The titles release edits one stored video from beginning to end. Storage authorization does not use EDL paths. */
export function ensureTitleProject(input: StudioEdl, previous: StudioEdl): void {
	const videos = input.tracks.filter((track) => track.kind === 'video');
	const clip = videos[0]?.clips?.[0];
	const source = input.sources[0];
	const durationMs = previous.sources[0]?.durationMs;
	if (!durationMs || durationMs > STUDIO_EXPORT_MAX_DURATION_MS || input.settings.fps > STUDIO_EXPORT_MAX_FPS) {
		throw new StudioProjectError(422, 'unsupported_project');
	}
	if (input.id !== previous.id || input.sources.length !== 1 || !source || source.id !== 'source' ||
		source.path !== previous.sources[0]?.path || source.durationMs !== durationMs ||
		videos.length !== 1 || videos[0].muted || videos[0].clips?.length !== 1 ||
		!clip || clip.sourceId !== source.id || clip.inMs !== 0 || clip.outMs !== durationMs ||
		clip.timelineStartMs !== 0 || (clip.speed ?? 1) !== 1 || (clip.volume ?? 1) !== 1 ||
		input.tracks.some((track) => track.kind !== 'video' && track.kind !== 'title') ||
		input.transitions.length > 0 || JSON.stringify(input.settings) !== JSON.stringify(previous.settings)) {
		throw new StudioProjectError(422, 'unsupported_project');
	}
	const titles = input.tracks.flatMap((track) => track.titles ?? []);
	if (titles.length > 100 || titles.some((title) => title.startMs >= (durationMs ?? 0) ||
		title.style.sizePt > 96 || Object.values(title.text).some((line) => line.length > 500))) {
		throw new StudioProjectError(422, 'invalid_title');
	}
}

export async function readStudioProject(bucket: R2Bucket, video: VideoObject): Promise<ProjectState> {
	const existing = await bucket.get(projectKey(video.id));
	if (existing) return existing.json<StoredProject>();
	return { revision: null, project: fullSourceProject(video) };
}

export async function saveStudioProject(bucket: R2Bucket, video: VideoObject, basedOn: string | null, input: StudioEdl): Promise<StoredProject> {
	const key = projectKey(video.id);
	const existing = await bucket.get(key);
	const previous = existing ? await existing.json<StoredProject>() : { revision: null, project: fullSourceProject(video) };
	if (previous.revision !== basedOn) throw new StudioProjectError(409, 'project_changed');
	ensureTitleProject(input, previous.project);
	const parsed = studioEdlSchema.safeParse({
		...input,
		metadata: { ...input.metadata, createdAtMs: previous.project.metadata.createdAtMs, updatedAtMs: Date.now() },
	});
	if (!parsed.success) throw new StudioProjectError(422, 'unsupported_project');
	const project = parsed.data;
	const revision = crypto.randomUUID();
	const body = JSON.stringify({ revision, project });
	if (new TextEncoder().encode(body).length > MAX_DRAFT_BYTES) throw new StudioProjectError(422, 'project_too_large');
	const object = await bucket.put(key, body, {
		...json,
		onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
	});
	if (!object) throw new StudioProjectError(409, 'project_changed');
	return { revision, project };
}

export async function queueStudioExport(bucket: R2Bucket, queue: Pick<Queue<StudioRenderJob>, 'send'>, video: VideoObject, ownerId: string, revision: string) {
	const current = await readStudioProject(bucket, video);
	if (current.revision !== revision) throw new StudioProjectError(409, 'project_changed');
	const key = studioExportSpecKey(video.id, revision);
	const [existing, output] = await Promise.all([bucket.get(key), bucket.head(studioExportFileKey(video.id, revision))]);
	if (output) return { exportId: revision, status: 'ready' as const };
	const queued = { exportId: revision, status: 'queued' as const };
	const runId = crypto.randomUUID();
	let spec: StudioExportSpec;
	if (existing) {
		const prior = studioExportSpecSchema.safeParse(await existing.json());
		if (!prior.success) throw new StudioProjectError(422, 'unsupported_project');
		const [failure, heartbeat] = await Promise.all([
			bucket.head(studioExportFailureKey(video.id, revision, prior.data.runId)),
			bucket.head(studioExportHeartbeatKey(video.id, revision, prior.data.runId)),
		]);
		const now = Date.now();
		const claimIsFresh = now - existing.uploaded.getTime() < EXPORT_CLAIM_MS;
		const runIsLive = heartbeat && now - heartbeat.uploaded.getTime() < STUDIO_EXPORT_HEARTBEAT_MS;
		if (!failure && (claimIsFresh || runIsLive)) return queued;
		spec = { ...prior.data, runId, supersedes: [...(prior.data.supersedes ?? []), prior.data.runId ?? null] };
	} else {
		ensureTitleProject(current.project, current.project);
		const kit = await readBrandKit(bucket, ownerId) ?? DEFAULT_BRAND_KIT;
		const logo = kit.logo ? await bucket.get(assetKey(ownerId, kit.logo)) : null;
		const parsed = studioExportSpecSchema.safeParse({
			runId,
			width: current.project.settings.width,
			height: current.project.settings.height,
			fps: current.project.settings.fps,
			durationMs: current.project.sources[0].durationMs,
			titles: visibleStudioTitles(current.project),
			decor: { template: kit.lowerThird.style, side: kit.lowerThird.position, accent: kit.colors.primary, logo: !!logo },
		});
		if (!parsed.success) throw new StudioProjectError(422, 'unsupported_project');
		spec = parsed.data;
		if (logo) await bucket.put(studioExportLogoKey(video.id, revision), logo.body, { httpMetadata: logo.httpMetadata });
	}
	const claimed = await bucket.put(key, JSON.stringify(spec), {
		...json, onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
	});
	if (claimed) {
		try {
			await queue.send({ kind: 'studio_export', videoId: video.id, exportId: revision, runId });
		} catch (error) {
			await bucket.put(studioExportFailureKey(video.id, revision, runId), '{}', json);
			throw error;
		}
	}
	return queued;
}

export async function studioExportStatus(bucket: R2Bucket, videoId: string, exportId: string) {
	const [spec, file] = await Promise.all([
		bucket.get(studioExportSpecKey(videoId, exportId)),
		bucket.head(studioExportFileKey(videoId, exportId)),
	]);
	if (!spec) throw new StudioProjectError(404, 'export_not_found');
	const { runId } = await spec.json<Pick<StudioExportSpec, 'runId'>>();
	const failed = !file && await bucket.head(studioExportFailureKey(videoId, exportId, runId));
	return { exportId, status: file ? 'ready' as const : failed ? 'failed' as const : 'queued' as const };
}
