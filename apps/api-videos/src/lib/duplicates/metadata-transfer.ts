import { captionVersionOriginalKey, publishedSubtitleTracks, subtitleTrackKey, subtitleTrackSource, subtitleVideoFields, type SubtitleMetadata, type SubtitleTrack, type VideoChapterData } from '@al-ummah/shared-types';
import { parseChapters } from '../chapters/parser';
import R2Repository, { CREATE_ONLY } from '../r2Repo';
import { deleteVersion, unpublishVersion, versionRow, type CaptionVersionsEnv } from '../captions/versions';
import type { EvidenceVideo } from './index-evidence';
import type { RemovalEnv } from './removal-job';

interface CaptionCopy { track: SubtitleTrack; objects: { source: string; target: string; etag: string; targetEtag?: string }[] }
interface MetadataRow { item: string; value_json: string }

function explicitOrEffectiveChapters(video: EvidenceVideo): VideoChapterData | null {
  if (video.chapters?.chapters?.length) return video.chapters;
  if (!video.description || !video.duration) return null;
  const parsed = parseChapters(video.description, video.duration);
  return parsed.success && parsed.chapters.length
    ? { chapters: parsed.chapters, source: 'imported', parsedAt: new Date().toISOString(), version: 1 }
    : null;
}

async function writeMetadataJournal(env: RemovalEnv, sourceId: string, item: string, value: unknown) {
  await env.SEARCH_DB.prepare(`
    INSERT INTO duplicate_metadata_journal(video_id, item, value_json) VALUES (?, ?, ?)
    ON CONFLICT(video_id, item) DO NOTHING
  `).bind(sourceId, item, JSON.stringify(value)).run();
}

async function metadataJournal(env: RemovalEnv, videoId: string) {
  return (await env.SEARCH_DB.prepare(
    'SELECT item, value_json FROM duplicate_metadata_journal WHERE video_id = ? ORDER BY item',
  ).bind(videoId).all<MetadataRow>()).results;
}

/** One journal row per track. Only transfers from before caption versions have a `storedAs` one. */
const captionItem = (track: SubtitleTrack) => 'caption:' + track.language + (track.storedAs ? '.' + track.storedAs : '');

/** What a copied file keeps of its source's: not which version of the other video it is, nor that video's publish count. */
const COPIED_FLAGS = ['track', 'quran', 'qtr'];

function captionUrl(track: SubtitleTrack, keeperId: string): string {
  const path = '/api/videos/' + encodeURIComponent(keeperId) + '/subtitles/' + encodeURIComponent(track.language) + (new URL(track.url, 'https://relative.invalid').search);
  try {
    const previous = new URL(track.url);
    if (previous.protocol === 'https:' || previous.protocol === 'http:') return previous.origin + path;
  } catch {
    // Legacy relative subtitle paths use the same API-relative route.
  }
  return path;
}

export async function transferDuplicateMetadata(env: RemovalEnv, source: EvidenceVideo, keeper: EvidenceVideo): Promise<void> {
  const videos = new R2Repository<EvidenceVideo>(env.videos);
  const existing = await metadataJournal(env, source.id);
  if (!existing.some(({ item }) => item === 'chapters') && !explicitOrEffectiveChapters(keeper)) {
    const chapters = explicitOrEffectiveChapters(source);
    if (chapters) await writeMetadataJournal(env, source.id, 'chapters', chapters);
  }

  const bucket = env.subtitles;
  const metadata = bucket && new R2Repository<SubtitleMetadata>(bucket);
  const keeperMeta = await metadata?.getObject(keeper.id + '/metadata.json');
  if (bucket && !keeper.subtitles?.length && !keeperMeta?.tracks?.length) {
    // What viewers see of the source; it becomes the keeper's own caption version (lib/captions/versionAdopt.ts)
    for (const track of publishedSubtitleTracks(source.subtitles ?? [])) {
      if (track.status !== 'ready' || !/^[a-zA-Z0-9-]{1,40}$/.test(track.language) ||
        !['vtt', 'srt', 'sbv'].includes(track.format)) continue;
      const files = [{ from: subtitleTrackKey(source.id, track), to: subtitleTrackKey(keeper.id, { language: track.language }) }];
      // The file as uploaded is the creator's, until it was edited
      const original = '/original/' + track.language + '.' + track.format;
      if (subtitleTrackSource(track) === 'creator' && (!track.versionId || track.versionEdit === 1)) files.push({
        from: track.versionId ? captionVersionOriginalKey(source.id, track.language, track.versionId, track.format) : source.id + original,
        to: keeper.id + original,
      });
      const objects: CaptionCopy['objects'] = [];
      for (const { from, to } of files) {
        const copy = await bucket.head(from);
        if (copy) objects.push({ source: from, target: to, etag: copy.etag });
        else if (!objects.length) break;
      }
      const { versionId, versionEdit: _edit, storedAs: _place, ...copied } = track;
      const moved = { ...copied, ...(versionId && subtitleTrackSource(track) === 'machine' ? { version: 1 } : {}), id: crypto.randomUUID(), url: captionUrl(track, keeper.id) };
      if (objects.length) await writeMetadataJournal(env, source.id, captionItem(moved), { track: moved, objects });
    }
  }

  const planned = await metadataJournal(env, source.id);
  const chapterRow = planned.find(({ item }) => item === 'chapters');
  const chapters = chapterRow && JSON.parse(chapterRow.value_json) as VideoChapterData;
  const copies = planned.filter(({ item }) => item.startsWith('caption:')).map(({ value_json }) => JSON.parse(value_json) as CaptionCopy);
  const copied: SubtitleTrack[] = [];
  if (bucket && metadata && copies.length &&
    (!keeper.subtitles?.length || keeper.subtitles.every((track) => !track.versionId && copies.some((copy) => copy.track.id === track.id)))) {
    for (const copy of copies) {
      let complete = true;
      for (const object of copy.objects) {
        // Its file is something else by now: the original must not come back without it
        if (!complete) break;
        const target = await bucket.head(object.target);
        if (target) {
          if (target.customMetadata?.duplicateSourceEtag !== object.etag ||
            target.customMetadata?.duplicateSourceVideo !== source.id ||
            (object.targetEtag && object.targetEtag !== target.etag)) complete = false;
          else object.targetEtag = target.etag;
          continue;
        }
        const from = await bucket.get(object.source);
        if (!from || from.etag !== object.etag) {
          complete = false;
          continue;
        }
        const written = await bucket.put(object.target, from.body, {
          onlyIf: CREATE_ONLY,
          httpMetadata: from.httpMetadata,
          customMetadata: { ...Object.fromEntries(Object.entries(from.customMetadata ?? {}).filter(([name]) => COPIED_FLAGS.includes(name))), duplicateSourceEtag: object.etag, duplicateSourceVideo: source.id },
        });
        if (written) object.targetEtag = written.etag;
        else complete = false;
      }
      await env.SEARCH_DB.prepare(`
        UPDATE duplicate_metadata_journal SET value_json = ? WHERE video_id = ? AND item = ?
      `).bind(JSON.stringify(copy), source.id, captionItem(copy.track)).run();
      if (complete) copied.push(copy.track);
    }
    if (copied.length) {
      const date = new Date().toISOString();
      await metadata.updateObject(keeper.id + '/metadata.json', (fresh) => {
        if (fresh.tracks.some((track) => !copied.some((copy) => copy.id === track.id))) return false;
        fresh.tracks = copied;
        fresh.dateModified = date;
        return true;
      }, { initial: () => ({ videoId: keeper.id, tracks: copied, dateCreated: date, dateModified: date }) });
    }
  }
  await videos.updateObject(keeper.id, (fresh) => {
    let changed = false;
    if (chapters && !explicitOrEffectiveChapters(fresh)) {
      fresh.chapters = chapters;
      fresh.hasChapters = true;
      changed = true;
    }
    if (copied.length && !fresh.subtitles?.length) {
      Object.assign(fresh, subtitleVideoFields(copied));
      changed = true;
    }
    return changed;
  });
}

/** A copied track that became one of the keeper's versions meanwhile goes with its version, unless someone worked on it. */
async function removeAdoptedCopy(env: RemovalEnv, keeperId: string, tracks: readonly SubtitleTrack[], copy: SubtitleTrack): Promise<boolean> {
  const live = publishedSubtitleTracks(tracks).find((track) => track.language === copy.language);
  if (!live?.versionId || live.uploadedAt !== copy.uploadedAt || live.fileSize !== copy.fileSize) return false;
  const versions = env as unknown as CaptionVersionsEnv;
  const row = await versionRow(versions, keeperId, live.versionId);
  if (!row || row.updated_at !== row.created_at) return false;
  await unpublishVersion(versions, keeperId, row.id);
  await deleteVersion(versions, keeperId, row.id);
  return true;
}

export async function reverseDuplicateMetadata(env: RemovalEnv, sourceId: string, keeperId: string): Promise<void> {
  const planned = await metadataJournal(env, sourceId);
  if (!planned.length) return;
  const videos = new R2Repository<EvidenceVideo>(env.videos);
  const keeper = await videos.getObject(keeperId);
  if (!keeper) return;
  const chapter = planned.find(({ item }) => item === 'chapters');
  const copies = planned.filter(({ item }) => item.startsWith('caption:')).map(({ value_json }) => JSON.parse(value_json) as CaptionCopy);
  const removable = new Set<string>();
  const bucket = env.subtitles;
  const metadata = bucket && new R2Repository<SubtitleMetadata>(bucket);
  const meta = await metadata?.getObject(keeperId + '/metadata.json');
  if (bucket && metadata) {
    for (const copy of copies) {
      if (await removeAdoptedCopy(env, keeperId, meta?.tracks ?? [], copy.track)) continue;
      const live = meta?.tracks.find((track) => track.language === copy.track.language && subtitleTrackSource(track) === subtitleTrackSource(copy.track));
      if (live && JSON.stringify(live) !== JSON.stringify(copy.track)) continue;
      const objects = await Promise.all(copy.objects.map(async (object) => ({
        ...object, live: await bucket.head(object.target),
      })));
      if (objects.some(({ etag, targetEtag, live: record }) => record &&
        (record.etag !== targetEtag || record.customMetadata?.duplicateSourceVideo !== sourceId ||
          record.customMetadata?.duplicateSourceEtag !== etag))) continue;
      removable.add(copy.track.id);
      for (const { target, live: record } of objects) if (record) await bucket.delete(target);
    }
    if (removable.size) await metadata.updateObject(keeperId + '/metadata.json', (fresh) => {
      fresh.tracks = fresh.tracks.filter((track) => !removable.has(track.id));
      fresh.dateModified = new Date().toISOString();
    });
  }
  await videos.updateObject(keeperId, (fresh) => {
    let changed = false;
    if (chapter && chapter.value_json === JSON.stringify(fresh.chapters)) {
      delete fresh.chapters;
      fresh.hasChapters = false;
      changed = true;
    }
    const subtitles = fresh.subtitles?.filter((track) => !removable.has(track.id));
    if (subtitles && subtitles.length !== fresh.subtitles?.length) {
      Object.assign(fresh, subtitleVideoFields(subtitles));
      changed = true;
    }
    return changed;
  });
}
