/**
 * A self-hosted stream's init segments (the codec settings its video needs). An encoder that starts again may come
 * back with other settings, so the RTMP relay (services/rtmp-relay) sends a new one with every connection and names it
 * after the first segment it belongs to: `init_<segment number>.mp4`. Other encoders use `init.mp4` or
 * `init_<0-999>.mp4`; those numbers say nothing about the segments.
 */
export const INIT_FILE = /^init(?:_(\d{1,20}))?\.mp4$/;

/** The number of the first segment an init file belongs to, when its name says it. */
export function initFirstSegment(file: string): number | null {
	const n = INIT_FILE.exec(file)?.[1];
	return n && n.length > 3 ? Number(n) : null;
}

/** The init file sent last, for a rendition whose live playlist names none any more (its encoder went on with MPEG-TS). */
export function lastInit(files: string[]): string | null {
	const inits = files.filter((file) => INIT_FILE.test(file));
	return inits.sort((a, b) => Number(INIT_FILE.exec(a)![1] ?? -1) - Number(INIT_FILE.exec(b)![1] ?? -1)).at(-1) ?? null;
}

/**
 * Which init file each segment of a rendition needs. `listed` is the one the live playlist names: right for every
 * segment unless it carries a segment number.
 */
export function initsFor(files: string[], listed: string | null): (seq: number) => string | null {
	if (!listed || initFirstSegment(listed) === null) return () => listed;
	const numbered = files
		.map((file) => ({ file, first: initFirstSegment(file) }))
		.filter((i): i is { file: string; first: number } => i.first !== null)
		.sort((a, b) => a.first - b.first);
	// Before the first of them: sent by another encoder, with its own file
	const before = files.find((f) => INIT_FILE.test(f) && initFirstSegment(f) === null) ?? numbered[0]?.file ?? listed;
	return (seq) => numbered.findLast((i) => i.first <= seq)?.file ?? before;
}
