import {
	makeStudioProject, studioEdlSchema, studioExportFailureKey, studioExportFileKey, studioExportLogoKey, studioExportSpecKey,
	studioExportSpecSchema, visibleStudioTitles, type StudioEdl, type StudioExportSpec, type StudioRenderJob, type VideoObject,
} from '@al-ummah/shared-types';
import type { MediaVideo } from '../media/r2-delivery';
import { assetKey, DEFAULT_BRAND_KIT, readBrandKit } from './brandKit';

type ProjectState = { revision: string | null; project: StudioEdl };
type StoredProject = ProjectState & { revision: string };
const projectKey = (videoId: string) => `studio-edits/${videoId}/project.json`;
const json = { httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } };
const MAX_DRAFT_BYTES = 100 * 1024;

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
	const project = studioEdlSchema.parse({
		...input,
		metadata: { ...input.metadata, createdAtMs: previous.project.metadata.createdAtMs, updatedAtMs: Date.now() },
	});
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
	const [existing, output] = await Promise.all([bucket.head(key), bucket.head(studioExportFileKey(video.id, revision))]);
	if (output) return { exportId: revision, status: 'ready' as const };
	if (!existing) {
		const kit = await readBrandKit(bucket, ownerId) ?? DEFAULT_BRAND_KIT;
		const logo = kit.logo ? await bucket.get(assetKey(ownerId, kit.logo)) : null;
		if (logo) await bucket.put(studioExportLogoKey(video.id, revision), logo.body, { httpMetadata: logo.httpMetadata });
		const spec: StudioExportSpec = studioExportSpecSchema.parse({
			width: current.project.settings.width,
			height: current.project.settings.height,
			fps: current.project.settings.fps,
			durationMs: current.project.sources[0].durationMs,
			titles: visibleStudioTitles(current.project),
			decor: { template: kit.lowerThird.style, side: kit.lowerThird.position, accent: kit.colors.primary, logo: !!logo },
		});
		await bucket.put(key, JSON.stringify(spec), { ...json, onlyIf: { etagDoesNotMatch: '*' } });
	}
	await bucket.delete(studioExportFailureKey(video.id, revision));
	await queue.send({ kind: 'studio_export', videoId: video.id, exportId: revision });
	return { exportId: revision, status: 'queued' as const };
}

export async function studioExportStatus(bucket: R2Bucket, videoId: string, exportId: string) {
	const [spec, file, failed] = await Promise.all([
		bucket.head(studioExportSpecKey(videoId, exportId)),
		bucket.head(studioExportFileKey(videoId, exportId)),
		bucket.head(studioExportFailureKey(videoId, exportId)),
	]);
	if (!spec) throw new StudioProjectError(404, 'export_not_found');
	return { exportId, status: file ? 'ready' as const : failed ? 'failed' as const : 'queued' as const };
}
