/**
 * The visibility a new upload gets when the caller leaves it out (wiki AUN-AGENTS AGT-D7): the
 * caller's default upload template for that channel, else their account-wide default, as Studio
 * pre-fills it. Neither (or no visibility in it): undefined, so initiate's own default applies.
 *
 * The default is the scope's pointer (`_default/<user>/<channel|_user>`); scopes saved before the
 * pointers fall back to the template marked `isDefault` among the scope's first 50.
 */
import type { UploadTemplate, VideoVisibility } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { readDefaultPointer } from '../uploadDefaultPointer';

const LEGACY_SCAN = 50;

async function scopeDefault(bucket: R2Bucket, userId: string, channelId: string | null): Promise<UploadTemplate | null> {
	const repo = new R2Repository<UploadTemplate>(bucket);
	const pointer = await readDefaultPointer(bucket, userId, channelId);
	if (pointer) {
		if (!pointer.defaultTemplateId) return null;
		const key = channelId ? `${userId}/${channelId}/${pointer.defaultTemplateId}` : `${userId}/${pointer.defaultTemplateId}`;
		return repo.getObject(key);
	}
	const prefix = channelId ? `${userId}/${channelId}/` : `${userId}/`;
	const listed = await bucket.list({ prefix, limit: LEGACY_SCAN });
	for (const object of listed.objects) {
		// The account scope's list also holds channel templates (`<user>/<channel>/<id>`): only its own
		if (!channelId && object.key.slice(prefix.length).includes('/')) continue;
		const template = await repo.getObject(object.key);
		if (template?.isDefault) return template;
	}
	return null;
}

export async function defaultUploadVisibility(bucket: R2Bucket | undefined, userId: string, channelId: string | null): Promise<VideoVisibility | undefined> {
	if (!bucket) return undefined;
	for (const scope of channelId && channelId !== userId ? [channelId, null] : [null]) {
		const template = await scopeDefault(bucket, userId, scope);
		if (template && template.isActive !== false) return template.template?.visibility ?? undefined;
	}
	return undefined;
}
