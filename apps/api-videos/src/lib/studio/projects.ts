import {
	makeStudioProject, pruneStudioTimelineSources, studioClipDuration, studioDuration, studioEdlSchema, studioExportFailureKey, studioExportFileKey, studioExportHeartbeatKey, studioExportLogoKey, studioExportSpecKey,
	STUDIO_EXPORT_HEARTBEAT_MS, STUDIO_EXPORT_LINE, STUDIO_EXPORT_ORDER, studioExportReplacedKey, studioNewestExportKey, STUDIO_EXPORT_MAX_DURATION_MS, STUDIO_EXPORT_MAX_FPS, studioExportSpecSchema, visibleStudioTitles,
	type StudioEdl, type StudioExportSpec, type StudioRenderJob, type VideoObject,
} from '@al-ummah/shared-types';
import type { MediaVideo } from '../media/r2-delivery';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { RecordId } from '../../validation/identifiers';
import { assetKey, DEFAULT_BRAND_KIT, readBrandKit } from './brandKit';

type ProjectState = { revision: string | null; project: StudioEdl; captionTimingReview?: boolean; activeExportId?: string };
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

type Source = StudioEdl['sources'][number];

export async function resolveTimelineSource(videos: R2Bucket, base: VideoObject, id: string) {
	const video = id === base.id ? base : await new R2Repository<VideoObject>(videos).getObject(id);
	if (!video || !base.channelId || video.channelId !== base.channelId) throw new StudioProjectError(404, 'video_not_found');
	const source = fullSourceProject(video).sources[0];
	const published = (video as VideoObject & MediaVideo).studioMedia?.active;
	return {
		source: id === base.id ? source : { ...source, id: `source-${video.id}` },
		title: video.title,
		playUrl: video.playUrl ?? video.videoUrl ?? '',
		published,
		video,
	};
}

function videoIdOf(source: Source): string {
	const prefix = 'aun:video:';
	const parsed = RecordId.safeParse(source.path.startsWith(prefix) ? source.path.slice(prefix.length) : '');
	if (!parsed.success) throw new StudioProjectError(422, 'unsupported_project');
	return parsed.data;
}

async function readSourceBindings(videos: R2Bucket, video: VideoObject, project: StudioEdl) {
	return Promise.all(project.sources.map(async (source, index) => {
		const videoId = videoIdOf(source);
		const found = await resolveTimelineSource(videos, video, videoId);
		if (source.id !== found.source.id || (index === 0 && videoId !== video.id) || (index > 0 && videoId === video.id) ||
			(index > 0 && source.durationMs > found.source.durationMs + 1000)) throw new StudioProjectError(422, 'unsupported_project');
		const choice = videoId === video.id ? 'original' as const : found.published;
		return { videoId, ...(choice ? { choice } : {}) };
	}));
}

export async function checkStudioTimeline(videos: R2Bucket, video: VideoObject, input: StudioEdl, previous: StudioEdl) {
	const tracks = input.tracks.filter((track) => track.kind === 'video');
	const duration = studioDuration(input);
	const track = tracks[0];
	if (input.id !== previous.id || !input.sources.length || input.sources.length > 32 || tracks.length !== 1 ||
		input.sources[0]?.durationMs !== previous.sources[0]?.durationMs || track.muted || !track.clips?.length || track.clips.length > 100 || duration > STUDIO_EXPORT_MAX_DURATION_MS ||
		input.settings.fps > STUDIO_EXPORT_MAX_FPS ||
		input.tracks.some((item) => item.kind !== 'video' && item.kind !== 'title') || input.transitions.length ||
		JSON.stringify(input.settings) !== JSON.stringify(previous.settings)) {
		throw new StudioProjectError(422, 'unsupported_project');
	}
	const titles = input.tracks.flatMap((track) => track.titles ?? []);
	if (titles.length > 100 || titles.some((title) =>
		title.style.sizePt > 96 || Object.values(title.text).some((line) => line.length > 500))) {
		throw new StudioProjectError(422, 'invalid_title');
	}
	return readSourceBindings(videos, video, input);
}

export async function readStudioProject(bucket: R2Bucket, video: VideoObject): Promise<ProjectState> {
	const existing = await bucket.get(projectKey(video.id));
	const state = existing ? await existing.json<StoredProject>() : { revision: null, project: fullSourceProject(video) };
	const media = (video as VideoObject & MediaVideo).studioMedia;
	return { ...state, project: pruneStudioTimelineSources(state.project), captionTimingReview: media?.captionTimingReview, activeExportId: media?.active !== 'original' ? media?.active : undefined };
}

export async function saveStudioProject(bucket: R2Bucket, videos: R2Bucket, video: VideoObject, basedOn: string | null, input: StudioEdl): Promise<StoredProject> {
	const key = projectKey(video.id);
	const existing = await bucket.get(key);
	const previous = existing ? await existing.json<StoredProject>() : { revision: null, project: fullSourceProject(video) };
	if (previous.revision !== basedOn) throw new StudioProjectError(409, 'project_changed');
	const pruned = pruneStudioTimelineSources(input);
	await checkStudioTimeline(videos, video, pruned, previous.project);
	const parsed = studioEdlSchema.safeParse({
		...pruned,
		metadata: { ...input.metadata, createdAtMs: previous.project.metadata.createdAtMs, updatedAtMs: Math.max(Date.now(), previous.project.metadata.updatedAtMs + 1) },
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
	const media = (video as VideoObject & MediaVideo).studioMedia;
	return { revision, project, captionTimingReview: media?.captionTimingReview, activeExportId: media?.active !== 'original' ? media?.active : undefined };
}

export async function queueStudioExport(bucket: R2Bucket, videos: R2Bucket, queue: Pick<Queue<StudioRenderJob>, 'send'>, video: VideoObject, ownerId: string, revision: string) {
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
		const kit = await readBrandKit(bucket, ownerId) ?? DEFAULT_BRAND_KIT;
		const logo = kit.logo ? await bucket.get(assetKey(ownerId, kit.logo)) : null;
		const sources = await checkStudioTimeline(videos, video, current.project, current.project);
		const track = current.project.tracks.find(({ kind }) => kind === 'video');
		const clips = [...track?.clips ?? []].sort((a, b) => a.timelineStartMs - b.timelineStartMs).map((clip) => ({
			source: current.project.sources.findIndex(({ id }) => id === clip.sourceId),
			inMs: clip.inMs, outMs: clip.outMs, timelineStartMs: clip.timelineStartMs,
			durationMs: studioClipDuration(clip), speed: clip.speed ?? 1, volume: clip.volume ?? 1,
		}));
		let offset = 0;
		const captionTimingReview = clips.some((clip) => {
			const aligned = clip.source === 0 && clip.inMs === offset && clip.timelineStartMs === offset && clip.speed === 1;
			offset = clip.outMs;
			return !aligned;
		}) || offset !== current.project.sources[0].durationMs;
		const parsed = studioExportSpecSchema.safeParse({
			runId,
			width: current.project.settings.width,
			height: current.project.settings.height,
			fps: current.project.settings.fps,
			durationMs: studioDuration(current.project),
			sources, clips, captionTimingReview,
			titles: visibleStudioTitles(current.project),
			decor: { template: kit.lowerThird.style, side: kit.lowerThird.position, accent: kit.colors.primary, logo: !!logo },
		});
		if (!parsed.success) throw new StudioProjectError(422, 'unsupported_project');
		spec = parsed.data;
		if (logo) await bucket.put(studioExportLogoKey(video.id, revision), logo.body, { httpMetadata: logo.httpMetadata });
	}
	const order = current.project.metadata.updatedAtMs;
	const claimed = await bucket.put(key, JSON.stringify(spec), {
		...json, ...(video.channelId ? { customMetadata: { [STUDIO_EXPORT_LINE]: video.channelId, [STUDIO_EXPORT_ORDER]: String(order) } } : {}),
		onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
	});
	if (claimed) {
		try {
			await queue.send({ kind: 'studio_export', videoId: video.id, exportId: revision, runId });
		} catch (error) {
			await bucket.put(studioExportFailureKey(video.id, revision, runId), '{}', json);
			throw error;
		}
		// An older version of this edit that still waits in line gives way to this one (apps/media studio-render.ts)
		await noteNewestExport(bucket, video.id, revision, order)
			.catch((error: unknown) => logger.warn('[Studio project] An older export may still run', { videoId: video.id, exportId: revision, error }));
	}
	return queued;
}

/** Names this export the newest, unless a later version of the edit was exported already, whoever writes last. */
async function noteNewestExport(bucket: R2Bucket, videoId: string, exportId: string, order: number): Promise<void> {
	const key = studioNewestExportKey(videoId);
	for (let attempt = 0; attempt < 5; attempt++) {
		const found = await bucket.get(key);
		if (found && (await found.json<{ order?: number }>()).order! >= order) return;
		if (await bucket.put(key, JSON.stringify({ exportId, order }), {
			...json, onlyIf: found ? { etagMatches: found.etag } : { etagDoesNotMatch: '*' },
		})) return;
	}
	throw new Error('newest export changed too often');
}

/** The export that stands in for this one: itself, or the newer version it gave way to while it waited in line. */
export async function standingExport(bucket: R2Bucket, videoId: string, exportId: string): Promise<string> {
	const seen = new Set<string>();
	for (let id = exportId; !seen.has(id);) {
		seen.add(id);
		const { by } = (await (await bucket.get(studioExportReplacedKey(videoId, id)))?.json<{ by?: string }>()) ?? {};
		if (!by) return id;
		id = by;
	}
	return exportId;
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
