/**
 * Long videos on several machines (videos admin → Video providers → Cloudflare R2 settings;
 * apps/media src/split.ts). A long encode is cut into windows; with this on, free transcode slots encode
 * windows of it at the same time. They are only what no video uses or waits for, below the max of the
 * concurrent transcodes setting (transcode-limit.ts), and are given back as soon as a video needs one.
 *
 * Stored at global_settings/ops/media-long-videos.json by api-videos (the change comes through admin-api,
 * super admins only, audited as media:long-videos). Missing = the defaults.
 */

export const LONG_VIDEOS_KEY = 'ops/media-long-videos.json';
export const LONG_VIDEOS_AUDIT_KEY = 'media:long-videos';
/** `maxMachines`: containers one video may have at once, its own included */
export const LONG_VIDEOS_DEFAULTS = { enabled: true, maxMachines: 8 } as const;
export const LONG_VIDEOS_RANGE = { min: 2, max: 32 } as const;
/** Readers keep the stored value this long. */
export const LONG_VIDEOS_CACHE_MS = 30_000;

export interface LongVideos {
	enabled: boolean;
	maxMachines: number;
}

export interface LongVideosDoc extends LongVideos {
	updatedAt: string | null;
	updatedBy: string | null;
}

export interface LongVideosView extends LongVideosDoc {
	isDefault: boolean;
	defaults: LongVideos;
	range: { min: number; max: number };
	/** Set by admin-api: true when the caller may change it (super admins) */
	canEdit?: boolean;
}

export type LongVideosProblem = 'not_a_switch' | 'not_whole_number' | 'out_of_range';
export type LongVideosField = 'enabled' | 'maxMachines';

/** The first problem with this setting, or null when it can be saved. */
export function longVideosProblem(enabled: unknown, maxMachines: unknown): { problem: LongVideosProblem; field: LongVideosField } | null {
	if (typeof enabled !== 'boolean') return { problem: 'not_a_switch', field: 'enabled' };
	if (typeof maxMachines !== 'number' || !Number.isInteger(maxMachines)) return { problem: 'not_whole_number', field: 'maxMachines' };
	if (maxMachines < LONG_VIDEOS_RANGE.min || maxMachines > LONG_VIDEOS_RANGE.max) return { problem: 'out_of_range', field: 'maxMachines' };
	return null;
}

/** A stored document, or null when missing or invalid (the defaults apply). */
export function parseLongVideosDoc(raw: unknown): LongVideosDoc | null {
	const r = raw as Partial<LongVideosDoc> | null;
	if (!r || typeof r !== 'object' || longVideosProblem(r.enabled, r.maxMachines)) return null;
	return {
		enabled: r.enabled as boolean,
		maxMachines: r.maxMachines as number,
		updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
		updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
	};
}

export function longVideosView(doc: LongVideosDoc | null): LongVideosView {
	return {
		...LONG_VIDEOS_DEFAULTS,
		updatedAt: null,
		updatedBy: null,
		...doc,
		isDefault: !doc,
		defaults: { ...LONG_VIDEOS_DEFAULTS },
		range: { ...LONG_VIDEOS_RANGE },
	};
}
