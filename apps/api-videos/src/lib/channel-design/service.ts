/**
 * Channel design (wiki AUN-CHANNEL-DESIGN §3, §4, §14): the entitlement, the draft and its history,
 * the themes a channel may choose, and the publish job.
 *
 * Storage (no new bucket or database):
 * - draft and published versions: R2 channel_sections, under design/{channelId}/ (channelDesignKeys);
 * - the design image library: design/{channelId}/images.json, files on the image CDN (./images.ts);
 * - the published design: the channel record's `design` field (R2 channels), which the page already reads;
 * - publishes: admin jobs of kind 'channel.design-publish' (retry, DLQ, the Errors page's Retry).
 */
import {
	BUILT_IN_PACKAGES, BUILT_IN_THEMES, DEFAULT_THEME, deriveChannelDesign, type ThemePackage,
} from '@al-ummah/theme-packages';
import {
	CHANNEL_DESIGN_HISTORY_KEEP, ChannelDesignError, DEFAULT_CHANNEL_DESIGN, THEME_REF, can, channelDesignKeys, channelDesignMedia, channelDesignSummary, channelRoleOf,
	collectChannelDesignImageIds, normalizeChannelDesign, type ChannelDesignImage,
	tierAllowsChannelDesign, type AdminJob, type Channel, type ChannelDesignInput, type ChannelDesignJobView, type ChannelDesignStudioView,
	type ChannelDesignThemeOption, type ChannelDesignUpgrade, type PublicChannelDesign, type PublishedChannelDesign,
	type ChannelDesignAdminView, type ChannelDesignReset, type ChannelDesignSummary,
} from '@al-ummah/shared-types';
import { createJob, getJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { channelOwnerTier } from '../creatorTiers';
import { upgradeMode } from '../upgradeMode';
import { designDraftFields, designFields, designImageFields } from '../answerFields';
import { logger } from '../logger';
import { listDesignImages } from './images';

export const CHANNEL_DESIGN_JOB = 'channel.design-publish' as const;
const ADMIN_API_TIMEOUT_MS = 5_000;

export interface DesignEnv extends JobEnv {
	channels: R2Bucket;
	channel_sections: R2Bucket;
	SEARCH_DB?: D1Database;
	ADMIN_API_URL?: string;
}

type Fetch = typeof fetch;

export class ChannelDesignAccessError extends Error {
	readonly status: 403 | 404 | 409;
	readonly code: string;
	constructor(status: 403 | 404 | 409, code: string) {
		super(code);
		this.name = 'ChannelDesignAccessError';
		this.status = status;
		this.code = code;
	}
}

// ── Channel and entitlement ────────────────────────────────────────────────

export async function readChannel(env: Pick<DesignEnv, 'channels'>, channelId: string): Promise<{ channel: Channel; etag: string } | null> {
	const object = await env.channels.get(channelId);
	if (!object) return null;
	const channel = await object.json<Channel>();
	if (!channel || channel.isDeleted) return null;
	return { channel, etag: object.etag };
}

/** The owner's tier decides (CD-D1); a channel role never brings its own tier. */
export async function channelEntitled(env: Pick<DesignEnv, 'SEARCH_DB'>, channel: Pick<Channel, 'userId'>): Promise<boolean> {
	if (!env.SEARCH_DB) return false;
	return tierAllowsChannelDesign(await channelOwnerTier(env.SEARCH_DB, channel.userId));
}

/**
 * Puts the design's short form on a public channel view (wiki AUN-CHANNEL-DESIGN §12) while the owner's
 * tier includes it: the apps' first paint, and the web channel pages' cue to read the full design.
 * Every public channel read (by id and by @handle) goes through here, so neither drops it.
 */
export async function attachDesignSummary<V extends object>(env: Pick<DesignEnv, 'SEARCH_DB'>, channel: Pick<Channel, 'userId'>, view: V | undefined): Promise<V | undefined> {
	const stored = (channel as { design?: PublishedChannelDesign | null }).design;
	if (view && stored && (await channelEntitled(env, channel).catch(() => false))) {
		(view as { design?: ChannelDesignSummary | null }).design = channelDesignSummary(stored);
	}
	return view;
}

/** Who may edit the design: the owner and channel roles with 'channel.design' (channel roles live in videos). */
export async function requireDesigner(env: DesignEnv, channelId: string, userId: string): Promise<{ channel: Channel; etag: string }> {
	const found = await readChannel(env, channelId);
	if (!found || found.channel.isHidden) throw new ChannelDesignAccessError(404, 'channel_not_found');
	if (!can(channelRoleOf(found.channel, userId), 'channel.design')) throw new ChannelDesignAccessError(403, 'channel_design_forbidden');
	return found;
}

// ── Themes ────────────────────────────────────────────────────────────────

const builtInOptions = (): ChannelDesignThemeOption[] =>
	BUILT_IN_THEMES.map((t) => ({ ref: `${t.id}@${t.version}`, id: t.id, version: t.version, name: { en: t.name.en, ar: t.name.ar }, kind: t.kind, builtIn: true, css: null }));

const adminBase = (env: Pick<DesignEnv, 'ADMIN_API_URL'>) => (env.ADMIN_API_URL ?? '').replace(/\/$/, '');

/** Built-ins, then the installed packages admin-api publishes. Installed ones are left out when admin-api can't answer. */
export async function themeOptions(env: Pick<DesignEnv, 'ADMIN_API_URL'>, fetchImpl: Fetch = fetch): Promise<ChannelDesignThemeOption[]> {
	const out = builtInOptions();
	const base = adminBase(env);
	if (!base) return out;
	try {
		const res = await fetchImpl(`${base}/public/themes`, { signal: AbortSignal.timeout(ADMIN_API_TIMEOUT_MS) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const body = (await res.json()) as { themes?: { id?: unknown; version?: unknown; name?: { en?: unknown; ar?: unknown }; css?: unknown }[] };
		for (const t of body.themes ?? []) {
			const ref = `${String(t.id)}@${String(t.version)}`;
			if (!THEME_REF.test(ref) || out.some((o) => o.id === t.id)) continue;
			out.push({
				ref, id: String(t.id), version: String(t.version), kind: 'installed', builtIn: false,
				name: { en: typeof t.name?.en === 'string' ? t.name.en : String(t.id), ar: typeof t.name?.ar === 'string' ? t.name.ar : String(t.id) },
				css: typeof t.css === 'string' && t.css.startsWith('https://') ? t.css : `${base}/public/themes/${String(t.id)}/${String(t.version)}/theme.css`,
			});
		}
	} catch (error) {
		logger.warn('[ChannelDesign] Installed themes unavailable; offering the built-ins', { error: error instanceof Error ? error.message : String(error) });
	}
	return out;
}

/** The theme package for a ref: a built-in from the bundle, an installed one from admin-api's immutable files. */
export async function themePackage(env: Pick<DesignEnv, 'ADMIN_API_URL'>, ref: string, fetchImpl: Fetch = fetch): Promise<ThemePackage> {
	const m = THEME_REF.exec(ref);
	if (!m) throw new Error(`Bad theme ref ${ref}`);
	const [, id, version] = m;
	const builtIn = BUILT_IN_PACKAGES[id];
	if (builtIn) return builtIn;
	const base = adminBase(env);
	if (!base) throw new Error('ADMIN_API_URL is not set; installed themes cannot be read');
	const res = await fetchImpl(`${base}/public/themes/${id}/${version}/theme.json`, { signal: AbortSignal.timeout(ADMIN_API_TIMEOUT_MS) });
	if (!res.ok) throw new Error(`Theme ${ref} unavailable (HTTP ${res.status})`);
	return (await res.json()) as ThemePackage;
}

/** The site's theme now, as a ref: what a channel on "the platform's theme" is derived against. */
export async function siteThemeRef(env: Pick<DesignEnv, 'ADMIN_API_URL'>, fetchImpl: Fetch = fetch): Promise<string> {
	const builtIn = (id: string) => {
		const t = BUILT_IN_THEMES.find((b) => b.id === id) ?? BUILT_IN_THEMES.find((b) => b.id === DEFAULT_THEME)!;
		return `${t.id}@${t.version}`;
	};
	const base = adminBase(env);
	if (!base) return builtIn(DEFAULT_THEME);
	const res = await fetchImpl(`${base}/public/site-theme`, { signal: AbortSignal.timeout(ADMIN_API_TIMEOUT_MS) });
	if (!res.ok) throw new Error(`Site theme unavailable (HTTP ${res.status})`);
	const body = (await res.json()) as { theme?: string; package?: { id?: string; version?: string } };
	if (body.package?.id && body.package.version) return `${body.package.id}@${body.package.version}`;
	return builtIn(body.theme ?? DEFAULT_THEME);
}

// ── Draft and history ─────────────────────────────────────────────────────

export async function readDraft(env: Pick<DesignEnv, 'channel_sections'>, channelId: string): Promise<{ draft: ChannelDesignInput; etag: string } | null> {
	const object = await env.channel_sections.get(channelDesignKeys.draft(channelId));
	if (!object) return null;
	return { draft: await object.json<ChannelDesignInput>(), etag: object.etag };
}

/**
 * Saves the draft with an etag check: `etag` null means "there is no draft yet" (create-only).
 * A stale etag is 409 `channel_design_conflict` (another tab or person saved first).
 */
export async function saveDraft(env: Pick<DesignEnv, 'channel_sections'>, channelId: string, draft: ChannelDesignInput, etag: string | null): Promise<string> {
	const written = await env.channel_sections.put(channelDesignKeys.draft(channelId), JSON.stringify(draft), {
		httpMetadata: { contentType: 'application/json' },
		onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
	});
	if (!written) throw new ChannelDesignAccessError(409, 'channel_design_conflict');
	return written.etag;
}

export async function readVersion(env: Pick<DesignEnv, 'channel_sections'>, channelId: string, version: number): Promise<PublishedChannelDesign | null> {
	const object = await env.channel_sections.get(channelDesignKeys.version(channelId, version));
	return object ? object.json<PublishedChannelDesign>() : null;
}

/** Published versions, newest first. */
export async function listVersions(env: Pick<DesignEnv, 'channel_sections'>, channelId: string): Promise<number[]> {
	const prefix = channelDesignKeys.versions(channelId);
	const versions: number[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.channel_sections.list({ prefix, cursor, limit: 1000 });
		for (const o of page.objects) {
			const n = Number(o.key.slice(prefix.length).replace(/\.json$/, ''));
			if (Number.isInteger(n) && n > 0) versions.push(n);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return versions.sort((a, b) => b - a);
}

/** The channel's section ids (objects `{channelId}/{sectionId}`): a layout may only name these. */
async function sectionIds(env: Pick<DesignEnv, 'channel_sections'>, channelId: string): Promise<string[]> {
	const prefix = `${channelId}/`;
	const ids: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.channel_sections.list({ prefix, cursor, limit: 1000 });
		for (const o of page.objects) ids.push(o.key.slice(prefix.length));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return ids;
}

/**
 * Validates a draft against the themes a channel may choose, its own sections and its own image
 * library: every image the backdrop or a block names must be in the library and not rejected.
 */
export async function validateDraft(env: DesignEnv, channelId: string, raw: unknown, fetchImpl: Fetch = fetch): Promise<ChannelDesignInput> {
	return (await validateDraftWithImages(env, channelId, raw, fetchImpl)).input;
}

async function validateDraftWithImages(env: DesignEnv, channelId: string, raw: unknown, fetchImpl: Fetch = fetch): Promise<{ input: ChannelDesignInput; images: ChannelDesignImage[] }> {
	const [themes, sections] = await Promise.all([themeOptions(env, fetchImpl), sectionIds(env, channelId)]);
	const input = normalizeChannelDesign(raw, { themeRefs: themes.map((t) => t.ref), sectionIds: sections });
	const named = collectChannelDesignImageIds(input);
	if (!named.length) return { input, images: [] };
	const images = await listDesignImages(env, channelId);
	const usable = new Set(images.filter((i) => i.status !== 'rejected').map((i) => i.id));
	const backdrop = new Set([input.backdrop?.light?.imageId, input.backdrop?.dark?.imageId].filter(Boolean));
	for (const id of named) {
		if (!usable.has(id)) throw new ChannelDesignError(backdrop.has(id) ? 'backdrop' : 'layout', `image ${id} unknown_image`);
	}
	return { input, images };
}

// ── Jobs ──────────────────────────────────────────────────────────────────

export function jobView(job: AdminJob): ChannelDesignJobView {
	const version = typeof job.result?.version === 'number' ? job.result.version : null;
	return {
		id: job.id, channelId: job.targetId, status: job.status, attempts: job.attempts, error: job.lastError,
		version, createdAt: job.createdAt, updatedAt: job.updatedAt,
	};
}

export async function latestJob(env: DesignEnv, channelId: string): Promise<AdminJob | null> {
	if (!env.SEARCH_DB) return null;
	const row = await env.SEARCH_DB
		.prepare('SELECT id FROM admin_jobs WHERE kind = ? AND target_kind = ? AND target_id = ? ORDER BY created_at DESC LIMIT 1')
		.bind(CHANNEL_DESIGN_JOB, 'channel', channelId)
		.first<{ id: string }>();
	return row ? getJob(env, row.id) : null;
}

/** A stable job id from the request's idempotency key: a repeated click returns the same job. */
async function jobIdFor(channelId: string, actorId: string, key: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`channel-design:${channelId}:${actorId}:${key}`)));
	digest[6] = (digest[6] & 0x0f) | 0x50;
	digest[8] = (digest[8] & 0x3f) | 0x80;
	const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/**
 * Queues a publish. The endpoint has validated the draft the owner saw; the job gets that snapshot, so
 * it publishes exactly it however the draft changes meanwhile, and a replay publishes the same thing.
 */
export async function enqueuePublish(env: DesignEnv, channelId: string, actorId: string, input: ChannelDesignInput, idempotencyKey: string): Promise<AdminJob> {
	const id = await jobIdFor(channelId, actorId, idempotencyKey);
	return createJob(env, { id, kind: CHANNEL_DESIGN_JOB, targetKind: 'channel', targetId: channelId, actorId, params: { input } });
}

/**
 * The publish job (idempotent): derive and clamp the colours (§5) per enabled mode and for
 * prefers-contrast: more, write version n, set the channel's `design`, keep the last 20 versions.
 * A replayed job finds its version already written and only finishes the channel write.
 */
export async function runChannelDesignPublish(env: DesignEnv, job: AdminJob, fetchImpl: Fetch = fetch): Promise<JobOutcome> {
	const channelId = job.targetId;
	const found = await readChannel(env, channelId);
	if (!found) return { done: true, result: { skipped: 'channel_gone' } };
	if (!(await channelEntitled(env, found.channel))) throw new Error('channel_design_not_in_tier: the owner’s tier no longer includes channel design');
	// An admin reset the design after this publish was asked for: it must not bring it back
	const reset = (found.channel as ChannelWithDesign).designReset;
	if (reset && Date.parse(job.createdAt) <= Date.parse(reset.at)) return { done: true, result: { skipped: 'reset_by_admin' } };

	// A replay: this job already wrote its version
	const already = typeof job.result?.version === 'number' ? await readVersion(env, channelId, job.result.version) : null;
	let published = already;
	if (!published) {
		// Checked again: a theme may have been removed, or a section deleted, since Publish was pressed
		const { input, images } = await validateDraftWithImages(env, channelId, job.params.input, fetchImpl);
		const derivedFor = input.themeRef ?? (await siteThemeRef(env, fetchImpl));
		const pkg = await themePackage(env, derivedFor, fetchImpl);
		const derive = { modes: input.modes, accent: input.accent, palette: input.palette ?? null, style: input.style ?? null, backdrop: input.backdrop ?? null };
		const normal = deriveChannelDesign(pkg, derive);
		const more = deriveChannelDesign(pkg, derive, { highContrast: true });
		// A background image is only as strong as text allows over it (normal contrast; prefers-contrast:
		// more reads its own --aun-channel-backdrop-opacity from varsMore). One that can't be shown readably is dropped
		const backdrop = clampedBackdrop(input.backdrop ?? null, normal.backdropOpacity);
		if (input.backdrop) input.backdrop = backdrop;
		const versions = await listVersions(env, channelId);
		const version = (versions[0] ?? 0) + 1;
		published = {
			...input, version, publishedAt: new Date().toISOString(), publishedBy: job.actorId, derivedFor,
			vars: normal.vars, varsMore: more.vars, tokens: normal.tokens, checks: normal.checks,
			clamped: [...new Set([...normal.clamped, ...normal.fellBack])],
		};
		// The images it names: a page draws them with no other read (approved ones only; one approved
		// later is added by its check's result). Rebuilt from a fresh list when the channel is written.
		if (collectChannelDesignImageIds(input).length) published.media = channelDesignMedia(input, images);
		const written = await env.channel_sections.put(channelDesignKeys.version(channelId, version), JSON.stringify(published), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: { etagDoesNotMatch: '*' },
		});
		// Another publish took this number meanwhile: the retry reads the versions again
		if (!written) throw new Error(`Version ${version} was taken by another publish; retrying`);
		// Remember the version on the job before the channel write, so a replay does not write another
		job.result = { version };
		await env.SEARCH_DB?.prepare('UPDATE admin_jobs SET result = ? WHERE id = ?').bind(JSON.stringify({ version }), job.id).run();
		for (const old of versions.slice(CHANNEL_DESIGN_HISTORY_KEEP - 1)) await env.channel_sections.delete(channelDesignKeys.version(channelId, old));
	}
	await setChannelDesign(env, channelId, published);
	return { done: true, result: { version: published.version } };
}

function clampedBackdrop(backdrop: ChannelDesignInput['backdrop'], opacity: Partial<Record<'light' | 'dark', number>>): ChannelDesignInput['backdrop'] {
	if (!backdrop) return null;
	const out: NonNullable<ChannelDesignInput['backdrop']> = {};
	for (const mode of ['light', 'dark'] as const) {
		const image = backdrop[mode];
		if (!image) continue;
		const o = opacity[mode];
		if (o === undefined) out[mode] = image; // a mode the design doesn't show
		else if (o > 0) out[mode] = { ...image, opacity: o };
	}
	return out.light || out.dark ? out : null;
}

export const toInput = (d: PublishedChannelDesign): ChannelDesignInput => ({
	v: d.v, themeRef: d.themeRef, modes: d.modes, accent: d.accent, font: d.font, layout: d.layout,
	// v2 fields only when the version has them: a v1 version restores exactly as it was
	...(d.palette !== undefined ? { palette: d.palette } : {}),
	...(d.style !== undefined ? { style: d.style } : {}),
	...(d.backdrop !== undefined ? { backdrop: d.backdrop } : {}),
});

/** Writes (or clears) the channel record's `design` with an etag check; dateModified moves so cached views refresh. */
/** The design's media as the library is now (approved named images), or undefined when it names none. */
async function freshMedia(env: Pick<DesignEnv, 'channel_sections'>, channelId: string, design: PublishedChannelDesign): Promise<PublishedChannelDesign['media']> {
	if (!collectChannelDesignImageIds(design).length) return undefined;
	return channelDesignMedia(design, await listDesignImages(env, channelId));
}

const sameMedia = (a: PublishedChannelDesign['media'], b: PublishedChannelDesign['media']) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Writes (or clears) the channel record's `design` with an etag check; dateModified moves so cached
 * views refresh. With `channel_sections`, the design's image snapshot is rebuilt from the library as it
 * is now, and checked again after the write: a check's result (or a deletion) that lands meanwhile, or
 * a replayed job's old snapshot, never brings back a rejected image.
 */
export async function setChannelDesign(env: Pick<DesignEnv, 'channels'> & Partial<Pick<DesignEnv, 'channel_sections'>>, channelId: string, design: PublishedChannelDesign | null): Promise<void> {
	const withMedia = async (d: PublishedChannelDesign): Promise<PublishedChannelDesign> => {
		if (!env.channel_sections) return d;
		const media = await freshMedia(env as Pick<DesignEnv, 'channel_sections'>, channelId, d);
		const next = { ...d };
		if (media) next.media = media;
		else delete next.media;
		return next;
	};
	let written = false;
	for (let attempt = 1; attempt <= 6; attempt++) {
		written = false;
		const object = await env.channels.get(channelId);
		if (!object) return;
		const channel = await object.json<Channel & { design?: PublishedChannelDesign | null }>();
		if (design) design = await withMedia(design);
		if ((channel.design?.version ?? null) === (design?.version ?? null) && (design !== null || !channel.design)) {
			// Written already (a replay, or the loop below): only the snapshot may need refreshing
			if (!design || !channel.design || sameMedia(channel.design.media, design.media)) return;
			const next = { ...channel, design: { ...channel.design, media: design.media }, dateModified: new Date().toISOString() };
			if (!design.media) delete (next.design as { media?: unknown }).media;
			written = !!(await env.channels.put(channelId, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } }));
			if (written) continue;
			await new Promise((r) => setTimeout(r, 50 * attempt));
			continue;
		}
		// Never go back: a replayed older job must not replace a newer published version
		if (design && channel.design && channel.design.version > design.version) return;
		const next = { ...channel, dateModified: new Date().toISOString() } as Channel & { design?: PublishedChannelDesign };
		if (design) next.design = design;
		else delete next.design;
		written = !!(await env.channels.put(channelId, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } }));
		// Written: the next round checks the snapshot against the library once more, and returns
		if (written) continue;
		await new Promise((r) => setTimeout(r, 50 * attempt));
	}
	// The last round wrote the design: it stands (the next check's result keeps it in step)
	if (written) return;
	throw new Error('The channel kept changing; the design will be written on retry');
}

// ── Reads ─────────────────────────────────────────────────────────────────

export async function upgradeState(env: DesignEnv): Promise<ChannelDesignUpgrade> {
	try {
		return (await upgradeMode(env as never)).mode;
	} catch {
		return 'closed';
	}
}

export async function studioView(env: DesignEnv, channel: Channel & { design?: PublishedChannelDesign | null }, fetchImpl: Fetch = fetch): Promise<ChannelDesignStudioView> {
	const [entitled, draft, job, versions, themes, images] = await Promise.all([
		channelEntitled(env, channel),
		readDraft(env, channel.id),
		latestJob(env, channel.id).catch(() => null),
		listVersions(env, channel.id),
		themeOptions(env, fetchImpl),
		listDesignImages(env, channel.id),
	]);
	const published = channel.design ?? null;
	const history = (await Promise.all(versions.slice(0, CHANNEL_DESIGN_HISTORY_KEEP).map((v) => readVersion(env, channel.id, v))))
		.filter((v): v is PublishedChannelDesign => !!v)
		.map((v) => ({ version: v.version, publishedAt: v.publishedAt }));
	return {
		entitled,
		upgrade: entitled ? 'closed' : await upgradeState(env),
		draft: draft ? designDraftFields(draft.draft) : (published ? toInput(published) : DEFAULT_CHANNEL_DESIGN),
		draftEtag: draft?.etag ?? null,
		published: published && designFields(published),
		job: job ? jobView(job) : null,
		history,
		themes,
		// The library is part of the entitlement (the stored list is kept for when it comes back)
		images: entitled ? images.map(designImageFields) : [],
	};
}

/** What a page renders: the published design while the owner's tier includes it, else null (the platform default). */
export async function publicDesign(env: DesignEnv, channel: Channel & { design?: PublishedChannelDesign | null }): Promise<PublicChannelDesign> {
	const design = channel.design ?? null;
	if (!design || !(await channelEntitled(env, channel))) return { design: null, themeCss: null };
	const ref = design.themeRef;
	let themeCss: string | null = null;
	if (ref && !BUILT_IN_PACKAGES[ref.split('@')[0]]) {
		const base = adminBase(env);
		const [id, version] = ref.split('@');
		themeCss = base ? `${base}/public/themes/${id}/${version}/theme.css` : null;
		// No stylesheet: the theme can't be shown, so neither can colours derived for it
		if (!themeCss) return { design: null, themeCss: null };
	}
	return { design: designFields(design), themeCss };
}

// ── Admin (wiki AUN-CHANNEL-DESIGN §14.4) ─────────────────────────────────

type ChannelWithDesign = Channel & { design?: PublishedChannelDesign | null; designReset?: ChannelDesignReset };

async function historyOf(env: Pick<DesignEnv, 'channel_sections'>, channelId: string): Promise<ChannelDesignAdminView['history']> {
	const versions = await listVersions(env, channelId);
	return (await Promise.all(versions.slice(0, CHANNEL_DESIGN_HISTORY_KEEP).map((v) => readVersion(env, channelId, v))))
		.filter((v): v is PublishedChannelDesign => !!v)
		.map((v) => ({ version: v.version, publishedAt: v.publishedAt }));
}

/** The Design panel: the published design, its history, the latest publish job and the last reset. */
export async function adminDesignView(env: DesignEnv, channelId: string): Promise<ChannelDesignAdminView | null> {
	const found = await readChannel(env, channelId);
	if (!found) return null;
	const channel = found.channel as ChannelWithDesign;
	const [entitled, history, job] = await Promise.all([
		channelEntitled(env, channel),
		historyOf(env, channelId),
		latestJob(env, channelId).catch(() => null),
	]);
	return { entitled, published: channel.design ? designFields(channel.design) : null, history, job: job ? jobView(job) : null, reset: channel.designReset ?? null };
}

/**
 * Reset to the platform default: the published design is removed; the draft and the history stay,
 * so the owner can publish again. Publishes asked for before the reset are skipped when they run.
 * Idempotent: a second reset of a channel without a design records nothing new.
 */
export async function resetChannelDesign(env: Pick<DesignEnv, 'channels'>, channelId: string, actorId: string, reason: string): Promise<{ reset: ChannelDesignReset | null; channel: Channel }> {
	for (let attempt = 1; attempt <= 5; attempt++) {
		const object = await env.channels.get(channelId);
		if (!object) throw new ChannelDesignAccessError(404, 'channel_not_found');
		const channel = await object.json<ChannelWithDesign>();
		if (!channel.design) return { reset: null, channel };
		const now = new Date().toISOString();
		const reset: ChannelDesignReset = { at: now, by: actorId, reason, version: channel.design.version };
		const next: ChannelWithDesign = { ...channel, designReset: reset, dateModified: now };
		delete next.design;
		const written = await env.channels.put(channelId, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } });
		if (written) {
			logger.info('[ChannelDesign] Reset to the platform default', { channelId, actorId, version: reset.version });
			return { reset, channel: next };
		}
		await new Promise((r) => setTimeout(r, 50 * attempt));
	}
	throw new Error('The channel kept changing; try the reset again');
}
