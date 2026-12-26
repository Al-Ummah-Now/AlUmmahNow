/**
 * What Whisper writes down that nobody said (AUN-CAPTIONS §5.4): for captions and for the video review.
 */
import { CAPTION_PHANTOM_PHRASES } from '@al-ummah/shared-types';
import type { TranscriptSegment } from '../review/provider';

const norm = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const PHANTOMS = new Set(CAPTION_PHANTOM_PHRASES.map(norm));

/** A run of the same 1–4 words repeated 4+ times becomes one: Whisper's loop over music or noise. */
export function collapseLoops(text: string): string {
  let words = text.split(/\s+/).filter(Boolean);
  for (let n = 1; n <= 4; n++) {
    const out: string[] = [];
    let i = 0;
    while (i < words.length) {
      const gram = words.slice(i, i + n);
      let repeats = 1;
      while (gram.length === n && words.slice(i + repeats * n, i + (repeats + 1) * n).join(' ') === gram.join(' ')) repeats++;
      if (repeats >= 4) {
        out.push(...gram);
        i += repeats * n;
      } else {
        out.push(words[i]!);
        i++;
      }
    }
    words = out;
  }
  return words.join(' ');
}

/**
 * Drops what Whisper invents: a segment that is only a phantom phrase ("Thanks for watching"),
 * word loops, and a run of 3+ identical segments (kept once). Two identical segments in a row
 * stay: a reciter may repeat an ayah.
 */
export function filterTranscript(segments: TranscriptSegment[]): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  let run = 0;
  for (const segment of segments) {
    const text = collapseLoops(segment.text.trim());
    const key = norm(text);
    if (!key || PHANTOMS.has(key)) continue;
    const prev = out[out.length - 1];
    if (prev && norm(prev.text) === key) {
      run++;
      if (run >= 3) {
        // A third copy: the loop is kept once, stretched over the time it covered
        if (run === 3) out.pop();
        const first = out[out.length - 1]!;
        out[out.length - 1] = { ...first, endMs: segment.endMs };
        continue;
      }
    } else {
      run = 1;
    }
    out.push({ ...segment, text });
  }
  return out;
}
