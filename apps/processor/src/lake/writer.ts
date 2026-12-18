/**
 * Writes lake events to R2 (owner decision 2026-12-03 "Lake plan"; wiki AUN-ANALYTICS-LAKE).
 * One gzip NDJSON object per queue batch under the hour the processor received it; the format
 * and layout live in @al-ummah/shared-types/analytics-lake.
 */
import { arrivalPrefix, putLakeObject, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';

export { arrivalPrefix, readLakeObject } from '@al-ummah/shared-types/analytics-lake';

/** Stores one batch of events; returns the object key. Throws when R2 refuses it. */
export async function writeLakeObject(bucket: LakeBucket, events: readonly LakeEvent[], opts: { now?: number; id?: string } = {}): Promise<string> {
	const now = opts.now ?? Date.now();
	const key = `${arrivalPrefix(now)}${String(now).padStart(13, '0')}-${opts.id ?? crypto.randomUUID()}.ndjson.gz`;
	await putLakeObject(bucket, key, events);
	return key;
}
