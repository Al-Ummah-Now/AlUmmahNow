/**
 * Imports that differ from the creator's own track (PendingSubtitle): kept beside the video, shown
 * in Studio, and used or dismissed by the creator. Nothing here changes what viewers see until one
 * is used.
 */
import { pendingSubtitleKey, type PendingSubtitle, type SubtitleMetadata, type VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { SubtitleService } from './index';
import { storeSubtitleTrack, type StoreSubtitleResult } from './store';
import { readSubtitleMetadata } from './tracks';

const normalize = (text: string) => text.replace(/\r\n?/g, '\n').trim();

export async function subtitleTextHash(vtt: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalize(vtt)));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const matches = (language: string) => (p: PendingSubtitle) => p.language.toLowerCase() === language.toLowerCase();

export const findPending = (metadata: SubtitleMetadata | null | undefined, language: string) => metadata?.pending?.find(matches(language));

/** Removes `pending` from the metadata if it is still the one waiting; its file goes afterwards. */
async function clearPending(bucket: R2Bucket, videoId: string, pending: PendingSubtitle, dismiss: boolean): Promise<void> {
	await new R2Repository<SubtitleMetadata>(bucket).updateObject(`${videoId}/metadata.json`, (current) => {
		if (!current.pending?.some((p) => p.id === pending.id)) return false;
		current.pending = current.pending.filter((p) => p.id !== pending.id);
		if (dismiss) current.dismissedImports = { ...current.dismissedImports, [pending.language]: pending.hash };
		current.dateModified = new Date().toISOString();
		return true;
	});
	await bucket.delete(pendingSubtitleKey(videoId, pending));
}

/**
 * Keeps an import for the creator to decide on: the newest one per language. `differs` when they
 * already decided against this same text.
 */
export async function keepPending(bucket: R2Bucket, videoId: string, pending: PendingSubtitle, file: string): Promise<'pending' | 'differs'> {
	const before = await readSubtitleMetadata(bucket, videoId);
	if (before?.dismissedImports?.[pending.language] === pending.hash) return 'differs';
	if (findPending(before, pending.language)?.hash === pending.hash) return 'pending';
	await bucket.put(pendingSubtitleKey(videoId, pending), file, { httpMetadata: { contentType: 'text/plain' } });
	let replaced: PendingSubtitle | undefined;
	await new R2Repository<SubtitleMetadata>(bucket).updateObject(
		`${videoId}/metadata.json`,
		(current) => {
			replaced = findPending(current, pending.language);
			current.pending = [...(current.pending ?? []).filter((p) => !matches(pending.language)(p)), pending];
			current.dateModified = new Date().toISOString();
		},
		{ initial: () => new SubtitleService().createMetadata(videoId, []) },
	);
	if (replaced && pendingSubtitleKey(videoId, replaced) !== pendingSubtitleKey(videoId, pending)) await bucket.delete(pendingSubtitleKey(videoId, replaced));
	return 'pending';
}

export async function readPending(bucket: R2Bucket, videoId: string, language: string): Promise<{ pending: PendingSubtitle; file: string } | null> {
	const pending = findPending(await readSubtitleMetadata(bucket, videoId), language);
	const object = pending && (await bucket.get(pendingSubtitleKey(videoId, pending)));
	return pending && object ? { pending, file: await object.text() } : null;
}

/** The creator uses the import: it becomes their track of that language, keeping its name and default. */
export async function acceptPending(
	env: { videos: R2Bucket; subtitles: R2Bucket },
	video: Pick<VideoObject, 'id' | 'userId'>,
	language: string,
	opts: { userId: string; apiBaseUrl: string },
): Promise<StoreSubtitleResult | { status: 'none' }> {
	const found = await readPending(env.subtitles, video.id, language);
	if (!found) return { status: 'none' };
	const stored = await storeSubtitleTrack(env, video, { ...opts, file: found.file, language: found.pending.language, keepNameAndDefault: true });
	if (stored.status === 'ok') await clearPending(env.subtitles, video.id, found.pending, false);
	return stored;
}

export async function dismissPending(bucket: R2Bucket, videoId: string, language: string): Promise<boolean> {
	const pending = findPending(await readSubtitleMetadata(bucket, videoId), language);
	if (!pending) return false;
	await clearPending(bucket, videoId, pending, true);
	return true;
}
