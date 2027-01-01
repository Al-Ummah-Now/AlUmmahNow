/**
 * What the playback code decided for the videos of one answer, for the guard over that answer
 * (lib/media/blur-guard.ts). It was decided from the video's record as read in this request; the search index the
 * guard would ask can be behind it. A decision from a record kept from before is not noted: the index can be newer. Nothing is written into the answer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { blurPlay, type BlurPlay } from '@al-ummah/shared-types';

/** By video id */
export type BlurDecisions = ReadonlyMap<string, BlurPlay>;

const current = new AsyncLocalStorage<Map<string, BlurPlay>>();

/** Runs one request and gives what was decided in it. */
export async function collectBlurDecisions(run: () => Promise<unknown>): Promise<BlurDecisions> {
	const decisions = new Map<string, BlurPlay>();
	await current.run(decisions, run);
	return decisions;
}

/** lib/media/playback.ts, with the record it decided from, read in this request. */
export function noteBlurDecision(video: Parameters<typeof blurPlay>[0] & { id: string }): void {
	current.getStore()?.set(video.id, blurPlay(video));
}
