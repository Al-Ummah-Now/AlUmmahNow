/**
 * A transcript becomes a caption version (AUN-CAPTIONS §3.3): the Quran matcher over the speech,
 * cues whose Quran spans are references only, written to the subtitles bucket. Shared by the
 * review-transcript claim (claim.ts) and on-demand transcription (job.ts).
 */
import {
  captionCuesFromTranscript,
  captionDraftKey,
  captionVersionKey,
  matchQuran,
  transcriptWords,
  kidsTranscriptKey,
  validateCaptionCues,
  type CaptionCue,
  type CaptionDraft,
  type CaptionDraftOrigin,
  type CaptionVersionFile,
  type KidsTranscriptFile,
  type QuranIndex,
  type ReviewTranscriptFile,
} from '@al-ummah/shared-types';

export interface DraftBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagDoesNotMatch?: string } }): Promise<unknown>;
}

export type DraftOutcome = { status: 'drafted'; cues: number; quran: number } | { status: 'draft_exists' };

/** What was said as cues, with recitation as references to the official text. Throws when they fail validation. */
function transcriptCues(index: QuranIndex, segments: ReviewTranscriptFile['segments']): CaptionCue[] {
  const checked = validateCaptionCues(captionCuesFromTranscript(segments, matchQuran(index, transcriptWords(segments))));
  if (!checked.ok) throw new Error(`draft failed validation: ${(checked as Extract<typeof checked, { ok: false }>).error}`);
  return (checked as Extract<typeof checked, { ok: true }>).cues;
}

const quranSpans = (cues: readonly CaptionCue[]) => cues.reduce((n, c) => n + c.segments.filter((s) => s.type === 'quran').length, 0);

/**
 * The kids check's transcript (KidsTranscriptFile): not a draft, so no one reads or publishes it. No segments: the whole
 * video was listened to and nothing was said. A newer job's file of the same media replaces it; writing it twice changes nothing.
 */
export async function writeKidsTranscript(
  subtitles: DraftBucket,
  index: QuranIndex | null,
  t: { videoId: string; jobId: string; media: string; language: string; segments: ReviewTranscriptFile['segments'] },
  now = new Date(),
): Promise<{ cues: number; quran: number }> {
  if (t.segments.length && !index) throw new Error('no copy of the Quran text');
  const cues = t.segments.length ? transcriptCues(index!, t.segments) : [];
  const file: KidsTranscriptFile = { v: 1, videoId: t.videoId, jobId: t.jobId, media: t.media, language: t.language, cues, createdAt: now.toISOString() };
  await subtitles.put(kidsTranscriptKey(t.videoId, t.media), JSON.stringify(file), { httpMetadata: { contentType: 'application/json' } });
  return { cues: cues.length, quran: quranSpans(cues) };
}

/**
 * Writes the text of the run's caption version (`versionId`): its own file, so nothing else is touched,
 * and only the first time. An earlier delivery's stays: the creator may have changed it since.
 *
 * Without `versionId` (asked for by an api-videos from before versions) it is the draft of `language`:
 * without `replace` an existing draft is kept (draft_exists);
 * with it the new draft takes the next version. The job's own draft (`machine.jobId`) stays as it is: an
 * earlier delivery wrote it, and the creator may have changed it since. Throws when the cues fail validation.
 */
export async function writeTranscriptDraft(
  subtitles: DraftBucket,
  index: QuranIndex,
  d: {
    videoId: string;
    language: string;
    versionId?: string;
    replace: boolean;
    requestedBy: string;
    origin: CaptionDraftOrigin;
    machine: NonNullable<CaptionDraft['machine']>;
    segments: ReviewTranscriptFile['segments'];
  },
  now = new Date(),
): Promise<DraftOutcome> {
  const cues = transcriptCues(index, d.segments);

  const at = now.toISOString();
  const draft: CaptionDraft = {
    v: 1,
    videoId: d.videoId,
    language: d.language,
    version: 1,
    kind: 'source',
    origin: d.origin,
    edited: false,
    machine: d.machine,
    cues,
    createdAt: at,
    updatedAt: at,
    updatedBy: d.requestedBy,
  };
  const said = { status: 'drafted' as const, cues: cues.length, quran: quranSpans(cues) };
  if (d.versionId) {
    await subtitles.put(captionVersionKey(d.videoId, d.language, d.versionId), JSON.stringify({ ...draft, updatedBy: '', versionId: d.versionId } satisfies CaptionVersionFile), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    return said;
  }
  const key = captionDraftKey(d.videoId, d.language);
  const existing = await subtitles.get(key);
  const previous = existing ? (JSON.parse(await existing.text()) as CaptionDraft) : null;
  if (previous && d.machine.jobId && previous.machine?.jobId === d.machine.jobId) return said;
  if (d.replace) {
    if (previous) draft.version = (previous.version ?? 0) + 1;
    await subtitles.put(key, JSON.stringify(draft), { httpMetadata: { contentType: 'application/json' } });
  } else {
    const written = await subtitles.put(key, JSON.stringify(draft), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagDoesNotMatch: '*' } });
    if (!written) return { status: 'draft_exists' };
  }
  return said;
}
