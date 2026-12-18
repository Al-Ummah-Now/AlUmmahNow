import type { SubtitleCue } from '../subtitle.ts';

const LONG_CUE_THRESHOLD = 10_000;
const READABLE_CUE_LENGTH = 160;
const sentenceEnd = /[.!?؟][”’"»')\]]*$/u;
const clauseEnd = /[,;:،؛][”’"»')\]]*$/u;

/** Split only at word boundaries and reserve at least one WebVTT millisecond per piece. */
export function splitLongCue(cue: SubtitleCue): SubtitleCue[] {
  if (cue.text.length <= LONG_CUE_THRESHOLD || !Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime)) return [cue];
  const start = Math.round(cue.startTime * 1000);
  const end = Math.round(cue.endTime * 1000);
  const duration = end - start;
  if (start < 0 || duration < 2) return [cue];

  const words = cue.text.match(/\S+/gu) ?? [];
  const parts: string[] = [];
  const target = Math.max(READABLE_CUE_LENGTH, Math.ceil(cue.text.length / duration));
  for (let first = 0; first < words.length;) {
    if (parts.length === duration - 1) {
      parts.push(words.slice(first).join(' '));
      break;
    }
    let next = first + 1;
    let length = words[first].length;
    let sentence = 0;
    let clause = 0;
    while (next < words.length) {
      if (length >= target / 2) {
        if (sentenceEnd.test(words[next - 1])) sentence = next;
        if (clauseEnd.test(words[next - 1])) clause = next;
      }
      if (length + 1 + words[next].length > target) break;
      length += 1 + words[next].length;
      next++;
    }
    const boundary = next === words.length ? next : sentence || clause || next;
    parts.push(words.slice(first, boundary).join(' '));
    first = boundary;
  }
  if (parts.length < 2) return [cue];

  const total = parts.reduce((sum, text) => sum + text.length, 0);
  let elapsedText = 0;
  let nextStart = start;
  return parts.map((text, index) => {
    elapsedText += text.length;
    const proportionalEnd = start + Math.round(duration * elapsedText / total);
    const remaining = parts.length - index - 1;
    const nextEnd = Math.min(end - remaining, Math.max(nextStart + 1, proportionalEnd));
    const piece = { ...cue, startTime: nextStart / 1000, endTime: nextEnd / 1000, text };
    if (index > 0) delete piece.id;
    nextStart = nextEnd;
    return piece;
  });
}
