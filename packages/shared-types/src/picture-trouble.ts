/**
 * The daily item about blurring women in uploaded pictures on the admin's Errors page (api-videos lib/media/picture-check.ts):
 * stored in English, and read back by the admin app for its own words in the reader's language. Both here, so that the one can't
 * change without the other.
 */
export interface PictureTrouble {
	/** Pictures whose check failed */
	failed: number;
	/** Public files that could not be removed after several tries */
	stuck: number;
	/** Decisions of the team that could not be carried out after several tries */
	undone: number;
	/** Pictures that a person blurred and no blurred copy was made of: everybody sees a grey one */
	grey: number;
	/** Private originals that no row names, and when the first of them was found */
	waiting: number;
	since: number | null;
	/** The clean-up is stopped: nothing is deleted, so no day is named */
	stopped: boolean;
	/** How long after it was found an original is deleted */
	deletedAfterMs: number;
}

/** What the admin app needs of it. `deleted`: the day the first goes; null while the clean-up is stopped. */
export interface PictureTroubleRead extends Pick<PictureTrouble, 'failed' | 'stuck' | 'undone' | 'grey' | 'stopped'> {
	waiting: { count: number; found: string; deleted: string | null } | null;
}

const DAY_MS = 24 * 3600 * 1000;
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const STOPPED = 'The clean-up of picture files is stopped.';

/** Null: there is nothing to say. */
export function pictureTrouble({ failed, stuck, undone, grey, waiting, since, stopped, deletedAfterMs }: PictureTrouble): { title: string; message: string } | null {
	const parts: string[] = [];
	if (failed) parts.push(`Checks that failed: ${failed}. These pictures are shown as they are until they are checked again.`);
	if (stuck) parts.push(`Public files that could not be removed: ${stuck}. They are tried again at least once a day; the log says why ("still to remove").`);
	if (undone) parts.push(`Decisions about a blur that could not be carried out: ${undone}. They are tried again every hour ("A decision is still to carry out").`);
	if (grey) parts.push(`Pictures that a person blurred and that are shown grey, as no blurred copy could be made: ${grey}.`);
	if (waiting && since !== null) {
		parts.push(`Private originals that no record names: ${waiting}, the first found on ${day(since)}.`);
		if (!stopped) parts.push(`Each is deleted ${deletedAfterMs / DAY_MS} days after it was found, the first on ${day(since + deletedAfterMs)}.`);
		parts.push('If the database was restored they can be the last originals.');
		if (!stopped) parts.push('Ask the technical team to stop the clean-up if the database was restored.');
	}
	if (stopped) parts.push(`${STOPPED} Ask the technical team to start it again once the rows are restored.`);
	if (!parts.length) return null;
	return { title: failed || stuck || undone || grey ? 'Uploaded pictures could not be checked or moved' : 'Uploaded pictures need a look', message: parts.join(' ') };
}

/** The same from the stored text. Null: it is another one. */
export function readPictureTrouble(message: string): PictureTroubleRead | null {
	const count = (words: string) => Number(new RegExp(`${words}: (\\d+)`).exec(message)?.[1] ?? 0);
	const failed = count('Checks that failed');
	const stuck = count('Public files that could not be removed');
	const undone = count('Decisions about a blur that could not be carried out');
	const grey = count('shown grey, as no blurred copy could be made');
	const found = /Private originals that no (?:record|picture) names: (\d+), the first found on ([\d-]+)\./.exec(message);
	const stopped = message.includes(STOPPED);
	if (!failed && !stuck && !undone && !grey && !found && !stopped) return null;
	return { failed, stuck, undone, grey, stopped, waiting: found ? { count: Number(found[1]), found: found[2]!, deleted: /, the first on ([\d-]+)\./.exec(message)?.[1] ?? null } : null };
}
