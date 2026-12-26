/** The parts of the check that say where in a video something was said (run by timing.mjs). */
import { DEFAULT_VIDEO_REVIEW_SETTINGS } from '@al-ummah/shared-types';
import { WorkersAiModerationProvider, type AiRunner, type TranscriptSegment } from '../src/review/provider';
import { locateQuote, passagesOf } from '../src/review/words';
import { filterTranscript } from '../src/speech/filter';

export async function transcribe(ai: AiRunner, chunks: Array<{ base64: string; startMs: number; durationMs: number }>): Promise<TranscriptSegment[]> {
  const provider = new WorkersAiModerationProvider(ai, DEFAULT_VIDEO_REVIEW_SETTINGS.models, {});
  const heard = await Promise.all(chunks.map((chunk) => provider.transcribe(chunk, undefined, [])));
  return filterTranscript(heard.flat());
}

/** How far the transcript's own times may be off before a phrase counts as not found in its passage */
const NEAR_MS = 15_000;

/**
 * Where each phrase is found. As in the check, a quote is looked for in the passage it is from and nowhere else;
 * `words` false: as when the model gives no word times.
 */
export async function locate(transcript: TranscriptSegment[], phrases: Array<{ text: string; startMs: number; endMs: number }>, words: boolean): Promise<Array<{ startMs: number; endMs: number; approx: boolean } | null>> {
  const passages = passagesOf(words ? transcript : transcript.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })), 1500);
  return Promise.all(
    phrases.map(async (phrase) => {
      for (const passage of passages.filter((p) => p.startMs <= phrase.endMs + NEAR_MS && p.endMs >= phrase.startMs - NEAR_MS)) {
        const at = await locateQuote(phrase.text, passage.words);
        if (at) return { startMs: at.startMs, endMs: at.endMs, approx: at.approx };
      }
      return null;
    }),
  );
}
