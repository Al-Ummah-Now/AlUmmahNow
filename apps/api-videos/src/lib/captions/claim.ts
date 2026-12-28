/**
 * A transcript that exists already becomes a caption version: the video review's (VR11, #1296), or one
 * made on the creator's computer (D10). The work is a queued processor job (captions/claim.ts there);
 * this side makes the version and queues it, and learns how it ended from what the job leaves in the
 * bucket (versionAdopt.ts settleRuns).
 */
import { MessageType, captionClaimsPrefix, captionVersionId, onDeviceTranscriptKey, type CaptionClaimPayload, type CaptionClaimState } from '@al-ummah/shared-types';
import { CREATE_ONLY } from '../r2Repo';
import { CLAIM_STALE_MS, ensureVersions, versionAuthor } from './versionAdopt';
import { dropRunVersion, insertVersion, sha256Hex, versionRow, versionsDb, type CaptionVersionsEnv, type VersionRow } from './versions';

type Bucket = any;

/** The review transcript of a video, if the review media still hold one. */
export function reviewTranscriptKey(video: { review?: { manifestKey?: string } | null; r2?: { result?: { review?: { manifestKey?: string } | null } | null } | null }): string | null {
	// The review state names the manifest; the transcoder's own result holds it too (a review not yet queued)
	const manifest = video.review?.manifestKey ?? video.r2?.result?.review?.manifestKey;
	return manifest && /^review\/.+manifest\.json$/.test(manifest) ? manifest.replace(/manifest\.json$/, 'transcript.json') : null;
}

export async function transcriptAvailable(mediaPrivate: Bucket | undefined, key: string | null): Promise<boolean> {
	if (!key || !mediaPrivate) return false;
	return !!(await (mediaPrivate.head ? mediaPrivate.head(key) : mediaPrivate.get(key)));
}

/**
 * The claims at work or failed, as clients from before versions list them: one per language, and a
 * failed one only while nothing newer was made in it. `rows`: the video's versions, newest first.
 */
export async function listClaims(bucket: Bucket, videoId: string, rows: readonly VersionRow[], now = Date.now()): Promise<CaptionClaimState[]> {
	const states = new Map<string, CaptionClaimState>();
	const seen = new Set<string>();
	for (const row of rows) {
		const language = row.language.toLowerCase();
		const newest = !seen.has(language);
		seen.add(language);
		if (row.job_id || row.state === 'ready' || states.has(language) || (row.state === 'failed' && !newest)) continue;
		states.set(language, {
			language: row.language,
			status: row.state === 'failed' ? 'failed' : 'queued',
			requestedAt: row.created_at,
			requestedBy: row.created_by ?? '',
			...(row.state === 'failed' ? { error: row.error === 'transcript_gone' ? ('transcript_gone' as const) : ('failed' as const) } : {}),
		});
	}
	// Queued by the release before versions: a file per language
	const page = await bucket.list({ prefix: captionClaimsPrefix(videoId), limit: 1000 });
	const legacy = await Promise.all(
		page.objects
			.filter((o: { key: string }) => !o.key.slice(captionClaimsPrefix(videoId).length).startsWith('cv_'))
			.map(async (o: { key: string }) => ((await bucket.get(o.key)) as { json(): Promise<CaptionClaimState> } | null)?.json()),
	);
	for (const s of legacy as Array<CaptionClaimState | undefined>) {
		if (!s || states.has(s.language) || !(s.status === 'failed' || now - Date.parse(s.requestedAt) < CLAIM_STALE_MS)) continue;
		if (rows.some((r) => r.language === s.language && r.created_at >= s.requestedAt)) continue;
		states.set(s.language, s);
	}
	return [...states.values()];
}

export interface ClaimInput {
	videoId: string;
	language: string;
	requestedBy: string;
	/** One per press: the same press again is the same version */
	requestId?: string;
	from: { source: 'review'; transcriptKey: string } | { source: 'on_device'; transcript: string; engine: { provider: string; model?: string } };
}

/**
 * A transcript that is there already becomes a new version: the version is in progress until the
 * queued job wrote its text. Without a `requestId` (older clients) the same transcript sent again
 * while its version is in progress is that version.
 */
export async function startClaim(env: CaptionVersionsEnv & { queue: { send(m: unknown): Promise<unknown> } }, p: ClaimInput, now = new Date()): Promise<VersionRow> {
	const db = versionsDb(env);
	const { videoId, language, from } = p;
	const kind = from.source === 'on_device' ? 'device' : 'review';
	const requestKey = p.requestId ? await sha256Hex(`${videoId}|request|${kind}|${language}|${p.requestId}`) : null;
	const byPress = () => db.prepare('SELECT * FROM caption_versions WHERE request_key = ? AND video_id = ?').bind(requestKey, videoId).first<VersionRow>();
	const pressed = requestKey && (await byPress());
	if (pressed) return pressed;
	const rows = await ensureVersions(env, videoId, now.getTime());
	const hash = await sha256Hex(from.source === 'on_device' ? from.transcript : from.transcriptKey);
	if (!requestKey) {
		const running = rows.find((r) => r.kind === kind && r.state === 'in_progress' && r.language === language && r.content_hash === hash);
		if (running) return running;
	}

	const id = captionVersionId(now.getTime());
	const requestedAt = now.toISOString();
	const engine = from.source === 'on_device' ? from.engine : undefined;
	await db.batch(
		insertVersion(db, {
			id,
			video_id: videoId,
			language,
			kind,
			state: 'in_progress',
			request_key: requestKey,
			provider: engine?.provider ?? 'review-transcript',
			model: engine?.model ?? null,
			created_by: versionAuthor(p.requestedBy),
			created_at: requestedAt,
			content_hash: hash,
		}),
	);
	const row = await versionRow(env, videoId, id);
	// The same press at the same moment
	if (!row) return (await byPress())!;
	const written: string[] = [];
	try {
		let transcriptKey = from.source === 'review' ? from.transcriptKey : '';
		if (from.source === 'on_device') {
			// The language's own place first: the processor of the release before accepts no other
			transcriptKey = onDeviceTranscriptKey(videoId, language);
			const options = { httpMetadata: { contentType: 'application/json' }, onlyIf: CREATE_ONLY };
			if (!(await env.subtitles.put(transcriptKey, from.transcript, options))) {
				transcriptKey = onDeviceTranscriptKey(videoId, language, id);
				await env.subtitles.put(transcriptKey, from.transcript, options);
			}
			written.push(transcriptKey);
		}
		const payload: CaptionClaimPayload = {
			videoId,
			language,
			transcriptKey,
			...(engine ? { source: 'on_device' as const, engine } : {}),
			requestedBy: p.requestedBy,
			// For the release before: what its one draft per language held is a version already
			replace: true,
			versionId: id,
			requestedAt,
		};
		await env.queue.send({ id: crypto.randomUUID(), type: MessageType.CaptionClaimTranscript, payload, timestamp: now.getTime() });
	} catch (error) {
		await dropRunVersion(env, row);
		if (written.length) await env.subtitles.delete(written);
		throw error;
	}
	return row;
}
