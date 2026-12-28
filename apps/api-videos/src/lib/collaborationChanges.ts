/**
 * Changes to a video whose collaborators could not be told, because the search index took no write (AUN-958):
 * kept until the Errors page's Retry, or for KEPT_DAYS, in global_settings
 *
 *   ops/collaboration-changes/<change id>/<who made it, '-' for nobody>.json
 *
 * The Errors page has the change's id only. Who made it is personal data: the key names them, so an
 * account's export and erasure find it by listing.
 */
import type { COLLABORATION_ITEM_EVENTS, CollaborationItemKind } from '@al-ummah/shared-types';

const PREFIX = 'ops/collaboration-changes/';
const NOBODY = '-';
const KEPT_DAYS = 30;

export interface KeptChange {
	itemKind: CollaborationItemKind;
	itemId: string;
	event: (typeof COLLABORATION_ITEM_EVENTS)[number];
	/** When it happened */
	at: number;
}
/** The operations of an R2 bucket used here (privacy/scan.ts BucketLike has them too). */
interface ChangesBucket {
	list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string; uploaded?: Date }>; truncated: boolean; cursor?: string }>;
	get(key: string): Promise<{ json<T>(): Promise<T> } | null>;
	put(key: string, value: string): Promise<unknown>;
	delete(keys: string | string[]): Promise<void>;
}
export type CollaborationChangesEnv = { global_settings?: unknown };

const bucketOf = (env: CollaborationChangesEnv): ChangesBucket => {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	return env.global_settings as ChangesBucket;
};
const keyOf = (id: string, actorId: string | null) => `${PREFIX}${id}/${actorId ?? NOBODY}.json`;
const actorOf = (key: string): string | null => {
	const actor = key.slice(key.lastIndexOf('/') + 1, -'.json'.length);
	return actor === NOBODY ? null : actor;
};

export async function keepChange(env: CollaborationChangesEnv, id: string, actorId: string | null, change: KeptChange): Promise<void> {
	await bucketOf(env).put(keyOf(id, actorId), JSON.stringify(change));
}

/** The change as it was kept, with who made it; null when it is not kept (any more). */
export async function readChange(env: CollaborationChangesEnv, id: string): Promise<(KeptChange & { actorId: string | null }) | null> {
	const bucket = bucketOf(env);
	const key = (await bucket.list({ prefix: `${PREFIX}${id}/`, limit: 1 })).objects[0]?.key;
	const stored = key ? await bucket.get(key) : null;
	return stored && key ? { ...(await stored.json<KeptChange>()), actorId: actorOf(key) } : null;
}

export async function forgetChange(env: CollaborationChangesEnv, id: string, actorId: string | null): Promise<void> {
	await bucketOf(env).delete(keyOf(id, actorId));
}

async function* keptKeys(bucket: ChangesBucket, spend: () => void): AsyncGenerator<Array<{ key: string; uploaded?: Date }>> {
	let cursor: string | undefined;
	do {
		spend();
		const page = await bucket.list({ prefix: PREFIX, cursor });
		yield page.objects;
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** The kept changes this person made, for their export. `spend` counts the calls. */
export async function exportKeptChanges(env: CollaborationChangesEnv, userId: string, spend: () => void = () => {}): Promise<Record<string, unknown>[]> {
	const rows: Record<string, unknown>[] = [];
	if (!env.global_settings) return rows;
	const bucket = bucketOf(env);
	for await (const objects of keptKeys(bucket, spend)) {
		for (const { key } of objects.filter((o) => actorOf(o.key) === userId)) {
			spend();
			const change = await (await bucket.get(key))?.json<KeptChange>();
			if (change) rows.push({ action: change.event, itemKind: change.itemKind, itemId: change.itemId, at: new Date(change.at).toISOString() });
		}
	}
	return rows;
}

/** Their id leaves the kept changes; the collaborators can still be told. */
export async function anonymizeKeptChanges(env: CollaborationChangesEnv, userId: string, spend: () => void = () => {}): Promise<number> {
	if (!env.global_settings) return 0;
	const bucket = bucketOf(env);
	let changed = 0;
	for await (const objects of keptKeys(bucket, spend)) {
		for (const { key } of objects.filter((o) => actorOf(o.key) === userId)) {
			for (let calls = 0; calls < 3; calls++) spend();
			const change = await (await bucket.get(key))?.json<KeptChange>();
			if (change) await bucket.put(keyOf(key.slice(PREFIX.length, key.lastIndexOf('/')), null), JSON.stringify(change));
			await bucket.delete(key);
			changed++;
		}
	}
	return changed;
}

/** The daily cron: changes nobody retried in KEPT_DAYS are too old to tell. */
export async function forgetOldChanges(env: CollaborationChangesEnv, now = Date.now()): Promise<number> {
	if (!env.global_settings) return 0;
	const bucket = bucketOf(env);
	let forgotten = 0;
	for await (const objects of keptKeys(bucket, () => {})) {
		const old = objects.filter((o) => o.uploaded && o.uploaded.getTime() < now - KEPT_DAYS * 86_400_000).map((o) => o.key);
		if (old.length) await bucket.delete(old);
		forgotten += old.length;
	}
	return forgotten;
}
