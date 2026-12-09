/**
 * How long R2 keeps upload originals (videos admin → Video providers → Cloudflare R2 settings;
 * docs/media-delivery/ORIGINALS.md). The daily sweep (api-videos lib/media/originals.ts) deletes an
 * original kept at least `retentionDays` once its R2 rendition is ready, and any original older than
 * `maxDays` (a transcode that never succeeded). Never the original of a video R2 alone holds.
 *
 * Stored at global_settings/ops/media-originals-retention.json by api-videos (the change comes through
 * admin-api, super admins only, audited as media:originals-retention). Missing = the defaults, the
 * values the wrangler vars ORIGINALS_RETENTION_DAYS / ORIGINALS_MAX_DAYS used to hold.
 */

export const ORIGINALS_RETENTION_KEY = 'ops/media-originals-retention.json';
export const ORIGINALS_RETENTION_AUDIT_KEY = 'media:originals-retention';
export const ORIGINALS_RETENTION_DEFAULTS = { retentionDays: 30, maxDays: 90 } as const;
/**
 * Both 7..90 days, max ≥ retention. The ceiling is the bucket's lifecycle rule (outside this repo,
 * docs/media-delivery/ORIGINALS.md): it deletes anything under src/ after 120 days, so a longer
 * setting would not keep originals any longer. Raising the ceiling means changing that rule first.
 */
export const ORIGINALS_RETENTION_RANGE = { min: 7, max: 90 } as const;
/** Readers keep the stored value this long. */
export const ORIGINALS_RETENTION_CACHE_MS = 30_000;

export interface OriginalsRetention {
	retentionDays: number;
	maxDays: number;
}

export interface OriginalsRetentionDoc extends OriginalsRetention {
	updatedAt: string | null;
	updatedBy: string | null;
}

export interface OriginalsRetentionView extends OriginalsRetention {
	isDefault: boolean;
	updatedAt: string | null;
	updatedBy: string | null;
	defaults: OriginalsRetention;
	range: { min: number; max: number };
	/** Set by admin-api: true when the caller may change it (super admins) */
	canEdit?: boolean;
}

export type OriginalsRetentionField = 'retentionDays' | 'maxDays';
export type OriginalsRetentionProblem = 'not_whole_number' | 'out_of_range' | 'max_below_retention';

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** The first problem with this pair, or null when it can be saved. */
export function originalsRetentionProblem(retentionDays: unknown, maxDays: unknown): { problem: OriginalsRetentionProblem; field: OriginalsRetentionField } | null {
	const { min, max } = ORIGINALS_RETENTION_RANGE;
	if (!whole(retentionDays)) return { problem: 'not_whole_number', field: 'retentionDays' };
	if (!whole(maxDays)) return { problem: 'not_whole_number', field: 'maxDays' };
	if (retentionDays < min || retentionDays > max) return { problem: 'out_of_range', field: 'retentionDays' };
	if (maxDays < min || maxDays > max) return { problem: 'out_of_range', field: 'maxDays' };
	if (maxDays < retentionDays) return { problem: 'max_below_retention', field: 'maxDays' };
	return null;
}

/** A stored document, or null when missing or invalid (the defaults apply). */
export function parseOriginalsRetentionDoc(raw: unknown): OriginalsRetentionDoc | null {
	const r = raw as Partial<OriginalsRetentionDoc> | null;
	if (!r || typeof r !== 'object') return null;
	if (originalsRetentionProblem(r.retentionDays, r.maxDays)) return null;
	return {
		retentionDays: r.retentionDays as number,
		maxDays: r.maxDays as number,
		updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
		updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
	};
}

export function originalsRetentionView(doc: OriginalsRetentionDoc | null): OriginalsRetentionView {
	return {
		retentionDays: doc?.retentionDays ?? ORIGINALS_RETENTION_DEFAULTS.retentionDays,
		maxDays: doc?.maxDays ?? ORIGINALS_RETENTION_DEFAULTS.maxDays,
		isDefault: !doc,
		updatedAt: doc?.updatedAt ?? null,
		updatedBy: doc?.updatedBy ?? null,
		defaults: { ...ORIGINALS_RETENTION_DEFAULTS },
		range: { ...ORIGINALS_RETENTION_RANGE },
	};
}
