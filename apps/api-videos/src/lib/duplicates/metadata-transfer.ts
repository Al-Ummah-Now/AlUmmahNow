import { subtitleTrackKey, subtitleTrackSource, subtitleVideoFields, type SubtitleMetadata, type SubtitleTrack, type VideoChapterData } from '@al-ummah/shared-types';
import { parseChapters } from '../chapters/parser';
import R2Repository, { CREATE_ONLY } from '../r2Repo';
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

/** One journal row per track; a language's second track (storedAs) has its own. */
const captionItem = (track: SubtitleTrack) => 'caption:' + track.language + (track.storedAs ? '.' + track.storedAs : '');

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
    for (const track of source.subtitles ?? []) {
      if (track.status !== 'ready' || !/^[a-zA-Z0-9-]{1,40}$/.test(track.language) ||
        !['vtt', 'srt', 'sbv'].includes(track.format)) continue;
      const suffixes = [subtitleTrackKey('', track)];
      // The file as uploaded is the creator's
      if (subtitleTrackSource(track) === 'creator') suffixes.push('/original/' + track.language + '.' + track.format);
      const objects: CaptionCopy['objects'] = [];
      for (const suffix of suffixes) {
        const copy = await bucket.head(source.id + suffix);
        if (copy) objects.push({ source: source.id + suffix, target: keeper.id + suffix, etag: copy.etag });
        else if (suffix === suffixes[0]) break;
      }
      if (objects.length) await writeMetadataJournal(env, source.id, captionItem(track), {
        track: { ...track, id: crypto.randomUUID(), url: captionUrl(track, keeper.id) }, objects,
      });
    }
  }

  const planned = await metadataJournal(env, source.id);
  const chapterRow = planned.find(({ item }) => item === 'chapters');
  const chapters = chapterRow && JSON.parse(chapterRow.value_json) as VideoChapterData;
  const copies = planned.filter(({ item }) => item.startsWith('caption:')).map(({ value_json }) => JSON.parse(value_json) as CaptionCopy);
  const copied: SubtitleTrack[] = [];
  if (bucket && metadata && copies.length &&
    (!keeper.subtitles?.length || keeper.subtitles.every((track) => copies.some((copy) => copy.track.id === track.id)))) {
    for (const copy of copies) {
      let complete = true;
      for (const object of copy.objects) {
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
          customMetadata: { ...from.customMetadata, duplicateSourceEtag: object.etag, duplicateSourceVideo: source.id },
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
