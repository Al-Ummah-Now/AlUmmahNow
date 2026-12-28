/**
 * Caption versions (AUN-CAPTIONS): every transcription, translation, upload and import is a version
 * with its own id. Viewers see at most one version per language; the others are the channel's only.
 *
 * - The row (SEARCH_DB `caption_versions`, search migration 0189) says what exists, its number and
 *   which version is published: a unique index allows one per video and language.
 * - The text is one file per version in the subtitles bucket, under the video's own prefix, so
 *   whatever deletes a video's caption files deletes every version. Quran is verse keys only there,
 *   exactly as in a draft (captions.ts).
 * - Viewers' readers never open a version: they read the published track (publishedSubtitleTrack).
 */
import { captionDraftKey, captionDraftsPrefix, type CaptionCue, type CaptionDraft } from './captions';
import { subtitleTrackKey, subtitleTrackKeysByPreference, type SubtitleMetadata, type SubtitleTrack } from './subtitle';

export const CAPTION_VERSION_KINDS = ['transcribe', 'translate', 'upload', 'device', 'import', 'review'] as const;
export type CaptionVersionKind = (typeof CAPTION_VERSION_KINDS)[number];
export const CAPTION_VERSION_STATES = ['in_progress', 'ready', 'failed'] as const;
export type CaptionVersionState = (typeof CAPTION_VERSION_STATES)[number];

/** A version as `GET /api/videos/{videoId}/captions/versions` lists it. */
export interface CaptionVersion {
  /** `cv_` + ULID, permanent */
  id: string;
  /** "Version 3": counts up per video and language, and is never used again after a delete */
  number: number;
  videoId: string;
  language: string;
  kind: CaptionVersionKind;
  /** Goes up by one on every save: what PUT and publish check as `baseVersion` (0 until there is text) */
  version: number;
  state: CaptionVersionState;
  /** failed: why (a CaptionJobError, or `transcript_gone`) */
  error?: string;
  edited: boolean;
  cues: number;
  /** Quran suggestions nobody has accepted yet */
  pendingQuran: number;
  linesNeedingReview: number;
  createdAt: string;
  updatedAt: string;
  /** Absent for automatic runs and for people who are gone. Never an email */
  createdBy?: { id: string; name: string };
  jobId?: string;
  /** Translations: the version it was made from. Language and number stay after that one is deleted */
  sourceVersionId?: string;
  sourceLanguage?: string;
  sourceNumber?: number;
  /** What viewers see in this language */
  published: boolean;
  publishedAt?: string;
  /** The `version` that is live: lower than `version` when it was edited since */
  publishedVersion?: number;
}

/** A version as the videos admin sees it: also who made it by id, and what wrote it. */
export interface AdminCaptionVersion extends CaptionVersion {
  createdById: string | null;
  provider: string | null;
  model: string | null;
}

/** `GET …/versions/{versionId}`: with its text. */
export interface CaptionVersionDetail extends Omit<CaptionVersion, 'cues'> {
  cues: CaptionCue[];
  cueCount: number;
  /** A translation with Quran spans: the Quran Foundation edition its viewers see there */
  quranEdition?: { name: string } | null;
}

/** What the video of a stored version is, in its file: the draft document with the version's id. */
export interface CaptionVersionFile extends CaptionDraft {
  versionId: string;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CAPTION_VERSION_ID = /^cv_[0-9A-HJKMNP-TV-Z]{26}$/;
export const isCaptionVersionId = (id: unknown): id is string => typeof id === 'string' && CAPTION_VERSION_ID.test(id);

/** `cv_` + ULID: the time first, so ids sort by when they were made. `random`: 16 bytes or more. */
export function captionVersionId(ms: number, random: Uint8Array = crypto.getRandomValues(new Uint8Array(16))): string {
  let time = '';
  for (let left = Math.max(0, Math.floor(ms)), i = 0; i < 10; i++, left = Math.floor(left / 32)) time = CROCKFORD[left % 32] + time;
  let rest = '';
  for (let i = 0; i < 16; i++) rest += CROCKFORD[random[i]! % 32];
  return `cv_${time}${rest}`;
}

/** The `requestId` a client sends per press: the same one again returns the same run. */
export const CAPTION_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const captionVersionsPrefix = (videoId: string) => `${videoId}/versions/`;
/** A version's text: `<videoId>/versions/<lang>/<id>.json`. */
export const captionVersionKey = (videoId: string, language: string, id: string) => `${captionVersionsPrefix(videoId)}${language}/${id}.json`;
/** What else a version keeps, under its own folder. */
export const captionVersionFolder = (videoId: string, language: string, id: string) => `${captionVersionsPrefix(videoId)}${language}/${id}/`;
/** The text as it was published: what the kids check may count as heard, whatever was edited since. */
export const captionVersionSnapshotKey = (videoId: string, language: string, id: string, version: number) => `${captionVersionFolder(videoId, language, id)}v${version}.json`;
/** An uploaded or imported file as WebVTT, served as it is until somebody edits the version. */
export const captionVersionVttKey = (videoId: string, language: string, id: string) => `${captionVersionFolder(videoId, language, id)}track.vtt`;
/** The same file as it was received. */
export const captionVersionOriginalKey = (videoId: string, language: string, id: string, format: string) => `${captionVersionFolder(videoId, language, id)}original.${format}`;

const VERSION_FILE = /^([A-Za-z0-9-]{2,35})\/(cv_[0-9A-Z]{26})\.json$/;
const LEGACY_DRAFT = /^([^/]+)\.json$/;

interface CaptionsBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  list(options: { prefix: string; cursor?: string; limit?: number; delimiter?: string }): Promise<{ objects: Array<{ key: string }>; truncated?: boolean; cursor?: string }>;
}

async function listKeys(bucket: CaptionsBucket, prefix: string, delimiter?: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(delimiter ? { delimiter } : {}), ...(cursor ? { cursor } : {}) });
    keys.push(...page.objects.map((o) => o.key.slice(prefix.length)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/** The version files of a video, newest first in each language. */
export async function captionVersionFiles(bucket: CaptionsBucket, videoId: string): Promise<Array<{ language: string; id: string; key: string }>> {
  const prefix = captionVersionsPrefix(videoId);
  const files = (await listKeys(bucket, prefix)).flatMap((rest) => {
    const m = VERSION_FILE.exec(rest);
    return m ? [{ language: m[1]!, id: m[2]!, key: prefix + rest }] : [];
  });
  return files.sort((a, b) => a.language.localeCompare(b.language) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/**
 * Where a video's current captions are, per language: the version viewers see (with the channel's
 * corrections since), else the newest one. A language no version was made for yet (a video from
 * before versions that nobody opened since) has its draft.
 */
export async function currentCaptionKeys(bucket: CaptionsBucket, videoId: string): Promise<Map<string, string>> {
  const [files, legacy, metadata] = await Promise.all([
    captionVersionFiles(bucket, videoId),
    listKeys(bucket, captionDraftsPrefix(videoId), '/'),
    bucket.get(`${videoId}/metadata.json`),
  ]);
  const tracks = metadata ? ((JSON.parse(await metadata.text()) as SubtitleMetadata).tracks ?? []) : [];
  const published = new Set(tracks.map((t) => t.versionId).filter(Boolean));
  const out = new Map<string, string>();
  for (const language of new Set(files.map((f) => f.language))) {
    const own = files.filter((f) => f.language === language);
    out.set(language, (own.find((f) => published.has(f.id)) ?? own[0]!).key);
  }
  for (const rest of legacy) {
    const language = LEGACY_DRAFT.exec(rest)?.[1];
    if (language && !out.has(language)) out.set(language, captionDraftKey(videoId, language));
  }
  return out;
}

/**
 * The one answer to "the current captions of this video and language" for whoever reads a video's
 * captions on the channel's behalf (title and tag suggestions, Short suggestions, a copied Short).
 * Never for viewers: it may be unpublished.
 */
export async function readCurrentCaptions(bucket: CaptionsBucket, videoId: string, language: string): Promise<{ key: string; draft: CaptionDraft } | null> {
  const key = (await currentCaptionKeys(bucket, videoId)).get(language);
  const object = key ? await bucket.get(key) : null;
  return key && object ? { key, draft: JSON.parse(await object.text()) as CaptionDraft } : null;
}

/** Said of a published file whose track was taken down: nobody is served it. */
export const CAPTION_UNPUBLISHED_FLAG = 'unpublished';

const source = (track: SubtitleTrack) => (track.origin ? track.origin === 'upload' : !(track.isAutoGenerated || track.machineTranslation)) ? 'creator' : 'machine';

/**
 * The one track viewers get in a language. A video from before versions can hold two (the creator's
 * and a machine one): the default one of them, else the creator's.
 */
export function publishedSubtitleTrack<T extends SubtitleTrack>(tracks: readonly T[], language: string): T | undefined {
  const own = tracks.filter((t) => t.language.toLowerCase() === language.toLowerCase());
  return own.find((t) => t.isDefault) ?? own.find((t) => source(t) === 'creator') ?? own[0];
}

interface PublishedFile {
  text(): Promise<string>;
  customMetadata?: Record<string, string>;
}

/**
 * The WebVTT file viewers get in a language, for readers that have only the bucket (search, the
 * category and kids checks); null when there is none. A published version says so on the file itself,
 * so it is found also in the moment before the metadata lists it.
 */
export async function readPublishedCaptionFile<T extends PublishedFile>(bucket: { get(key: string): Promise<T | null> }, videoId: string, language: string): Promise<T | null> {
  const plainKey = subtitleTrackKey(videoId, { language });
  const plain = await bucket.get(plainKey);
  if (plain?.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] === '1') return null;
  if (plain?.customMetadata?.versionId) return plain;
  // From before versions: the metadata says which of the language's files it is
  const metadata = await bucket.get(`${videoId}/metadata.json`);
  const track = metadata ? publishedSubtitleTrack((JSON.parse(await metadata.text()) as SubtitleMetadata).tracks ?? [], language) : undefined;
  for (const key of new Set([...(track ? [subtitleTrackKey(videoId, track)] : []), ...subtitleTrackKeysByPreference(videoId, language)])) {
    const file = key === plainKey ? plain : await bucket.get(key);
    if (file) return file;
  }
  return null;
}

/** One track per language, in their stored order: what viewers' lists, players and search may use. */
export function publishedSubtitleTracks<T extends SubtitleTrack>(tracks: readonly T[]): T[] {
  return [...new Set(tracks.map((t) => t.language.toLowerCase()))].flatMap((language) => publishedSubtitleTrack(tracks, language) ?? []);
}
