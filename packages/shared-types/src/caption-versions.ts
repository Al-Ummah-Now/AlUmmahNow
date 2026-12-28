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
import { captionDraftsPrefix, type CaptionCue, type CaptionDraft } from './captions';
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
  list(options: { prefix: string; cursor?: string; limit?: number; delimiter?: string; include?: Array<'customMetadata'> }): Promise<{ objects: Array<{ key: string; uploaded?: Date; customMetadata?: Record<string, string> }>; truncated?: boolean; cursor?: string }>;
}

/** On a draft file from before versions: its text is a version now. When it has none, that one was deleted. */
export const CAPTION_DRAFT_ADOPTED = 'adopted';

type Listed = Awaited<ReturnType<CaptionsBucket['list']>>['objects'];

async function listAll(bucket: CaptionsBucket, options: { prefix: string; delimiter?: string; include?: Array<'customMetadata'> }): Promise<Listed> {
  const objects: Listed = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ ...options, ...(cursor ? { cursor } : {}) });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

/** The drafts from before versions that are no version yet, newest first. */
export async function unadoptedDraftFiles(bucket: CaptionsBucket, videoId: string): Promise<Array<{ language: string; key: string }>> {
  const prefix = captionDraftsPrefix(videoId);
  const objects = await listAll(bucket, { prefix, delimiter: '/', include: ['customMetadata'] });
  return objects
    .filter((o) => o.customMetadata?.[CAPTION_DRAFT_ADOPTED] !== '1')
    .sort((a, b) => (b.uploaded?.getTime() ?? 0) - (a.uploaded?.getTime() ?? 0))
    .flatMap((o) => {
      const language = LEGACY_DRAFT.exec(o.key.slice(prefix.length))?.[1];
      return language ? [{ language, key: o.key }] : [];
    });
}

/** Language codes are the same however they are spelled (`en-US`, `en-us`): what captions are grouped by. */
export const captionLanguageKey = (language: string) => language.toLowerCase();

/** The version files of a video, newest first in each language; `language` as it is in the file's place. */
export async function captionVersionFiles(bucket: CaptionsBucket, videoId: string): Promise<Array<{ language: string; id: string; key: string }>> {
  const prefix = captionVersionsPrefix(videoId);
  const files = (await listAll(bucket, { prefix })).flatMap(({ key }) => {
    const m = VERSION_FILE.exec(key.slice(prefix.length));
    return m ? [{ language: m[1]!, id: m[2]!, key }] : [];
  });
  return files.sort((a, b) => captionLanguageKey(a.language).localeCompare(captionLanguageKey(b.language)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/**
 * Where a video's current captions are, by captionLanguageKey: the version viewers see (with the
 * channel's corrections since), else the newest one. A language no version was made for yet (a video
 * from before versions that nobody opened since) has its draft.
 */
export async function currentCaptionKeys(bucket: CaptionsBucket, videoId: string): Promise<Map<string, string>> {
  const [files, legacy, metadata] = await Promise.all([
    captionVersionFiles(bucket, videoId),
    unadoptedDraftFiles(bucket, videoId),
    bucket.get(`${videoId}/metadata.json`),
  ]);
  const tracks = metadata ? ((JSON.parse(await metadata.text()) as SubtitleMetadata).tracks ?? []) : [];
  const published = new Set(tracks.map((t) => t.versionId).filter(Boolean));
  const out = new Map<string, string>();
  for (const file of files.filter((f) => published.has(f.id))) out.set(captionLanguageKey(file.language), file.key);
  for (const file of [...files, ...legacy]) {
    const language = captionLanguageKey(file.language);
    if (!out.has(language)) out.set(language, file.key);
  }
  return out;
}

/**
 * The one answer to "the current captions of this video and language" for whoever reads a video's
 * captions on the channel's behalf (title and tag suggestions, Short suggestions, a copied Short).
 * Never for viewers: it may be unpublished.
 */
export async function readCurrentCaptions(bucket: CaptionsBucket, videoId: string, language: string): Promise<{ key: string; draft: CaptionDraft } | null> {
  const key = (await currentCaptionKeys(bucket, videoId)).get(captionLanguageKey(language));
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
  if (plain?.customMetadata?.versionId) return plain;
  const served = (file: T | null) => (file?.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] === '1' ? null : file);
  const at = async (key: string) => (key === plainKey ? plain : bucket.get(key));
  const metadata = await bucket.get(`${videoId}/metadata.json`);
  const stored = metadata ? (JSON.parse(await metadata.text()) as SubtitleMetadata) : undefined;
  const track = publishedSubtitleTrack(stored?.tracks ?? [], language);
  // Its versions say what viewers see. Files from before them may still be there for a while: nobody is to read those
  if (stored?.publishSeq?.[captionLanguageKey(language)] !== undefined) return track ? served(await at(subtitleTrackKey(videoId, track))) : null;
  if (plain && !served(plain)) return null;
  // From before versions: the metadata says which of the language's files it is
  for (const key of new Set([...(track ? [subtitleTrackKey(videoId, track)] : []), ...subtitleTrackKeysByPreference(videoId, language)])) {
    const file = await at(key);
    if (file) return served(file);
  }
  return null;
}

/** One track per language, in their stored order: what viewers' lists, players and search may use. */
export function publishedSubtitleTracks<T extends SubtitleTrack>(tracks: readonly T[]): T[] {
  return [...new Set(tracks.map((t) => t.language.toLowerCase()))].flatMap((language) => publishedSubtitleTrack(tracks, language) ?? []);
}
