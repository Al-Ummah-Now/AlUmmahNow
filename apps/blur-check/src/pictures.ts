/**
 * One run over the uploaded pictures that wait (api-videos lib/media/picture-check.ts). No Cloudflare types here, so it
 * can be tested.
 */

/** No new picture is begun after this */
export const WORK_SECONDS = 8 * 60;
/** Reserved of the spending limit, about $0.14: the work, a slow start, the last picture, and a container that stops by itself */
export const RUN_MAX_SECONDS = WORK_SECONDS + 13 * 60;
const MAX_LOST = 3;

export type Answer = { result: 'none' } | { result: 'women'; bytes: ArrayBuffer; ext: string } | { result: 'failed'; reason: string };

export interface PicturesHost {
	waiting(): Promise<number>;
	next(): Promise<{ rev: string; bytes: ArrayBuffer } | null>;
	save(rev: string, answer: Answer): Promise<void>;
	reserve(tryId: string, seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settle(tryId: string, seconds: number): Promise<void>;
	start(): Promise<void>;
	check(bytes: ArrayBuffer): Promise<Answer>;
	stop(): Promise<void>;
	now(): number;
	log(text: string, data: object): void;
}

/**
 * Checks pictures until none waits. A picture whose check is lost has no answer: it is given out again later. After
 * MAX_LOST in a row the run ends, because then it is not the picture.
 */
export async function checkPictures(host: PicturesHost): Promise<{ checked: number; lost: number; note?: string }> {
	if (!(await host.waiting())) return { checked: 0, lost: 0 };
	const startedAt = host.now();
	const tryId = `pictures:${startedAt}`;
	const asked = await host.reserve(tryId, RUN_MAX_SECONDS);
	if (!asked.granted) {
		host.log('Pictures wait: nothing may be spent', { reason: asked.reason });
		return { checked: 0, lost: 0, note: asked.reason ?? 'refused' };
	}
	let checked = 0;
	let lost = 0;
	let inARow = 0;
	try {
		await host.start();
		while (inARow < MAX_LOST && host.now() - startedAt < WORK_SECONDS * 1000) {
			const picture = await host.next();
			if (!picture) break;
			try {
				await host.save(picture.rev, await host.check(picture.bytes));
				checked++;
				inARow = 0;
			} catch (error) {
				lost++;
				inARow++;
				host.log('A picture was not checked; it is tried again later', { rev: picture.rev, error: String(error).slice(0, 200) });
			}
		}
	} finally {
		// Not stopped for sure: the whole reservation stays counted
		await host.stop();
		await host.settle(tryId, Math.ceil((host.now() - startedAt) / 1000)).catch(() => undefined);
	}
	return { checked, lost };
}
