import type { SubtitleCue, SubtitleData, SubtitleFormat } from '../subtitle.ts';
import {
  cueOrdinal,
  isValidSpacerTiming,
  isValidTiming,
  isZeroDurationValidPoint,
  markZeroDurationRepaired,
  parseTimestamp,
  normalizeCueDigits,
  recordCueOrdinal,
  sanitizeText,
} from './parser.ts';
import { splitLongCue } from './split-long-cue.ts';

// Ignore invisible formatting and bidi control marks in structural lines only. Keep them in speech.
const structural = (line: string) => line.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '').trim();
const linesOf = (content: string) => content.trim().split(/\r\n|[\r\n]/);
const sbvTiming = /^-?\d{1,2}:\d{2}:[^\s,]+\s*,/;
const vttHeader = /^WEBVTT(?:\s|$)/;
const clockLike = /^-?\d{1,2}:\S+$/;
// SBV timestamps use H:MM:SS.mmm (two+ colons) or missing-hour fractional clocks like "0:05.000"/":06.000".
// Exclude explicit Quran verse references/ranges ("2:255, 3:18.", "2:255-257, 3:18", "2:255-2:257, 112:1",
// "112:1, 113:1-113:5") while keeping broad malformed multi-colon clock detection intact.
const sbvMultiColonClock = /^-?(?:\d{1,3}:[^:,\s]*:[^\s,]*|:(?:\d[^:,\s]*:[^\s,]*|:\d[^\s,]*))$/;
const sbvShortFractionalClock = /^-?\d{0,2}:[0-9A-Za-z]{1,2}\.\d+$/;
const sbvWeakClock = /^-?(?:\d{1,3}:[^\s,]+|:\d[^\s,]*)$/;
const verseRefOrRange = /^(?:(?![:-])\p{P})*\d{1,3}:\d{1,3}(?:[-\u2013\u2014](?:\d{1,3}:)?\d{1,3})?(?:(?![:-])\p{P})*$/u;
const isSbvClock = (s: string) =>
  !verseRefOrRange.test(s) && (sbvMultiColonClock.test(s) || sbvShortFractionalClock.test(s));
// Narrow allowlist of harmless formatting-only payloads (blank/whitespace, empty subtitle styling tags,
// line-break tags, WebVTT inline timestamps, and bare CEA-608 speaker chevrons). Strictly linear-time
// (no ambiguous repetition) and never matches <script>, <style>, <img>, <>, etc.
const HARMLESS_FORMATTING_ONLY =
  /^(?:[\s\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]|<\/?(?:c|i|b|u|s|font|v|lang|ruby|rt)(?:\.[A-Za-z0-9_-]+)*(?:\s[^<>]*)?>|<br(?:\s*\/)?>|<\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?>|(?<!>)>{1,3}(?!>))*$/i;

export function detectCueFormat(content: string): SubtitleFormat | 'unknown' {
  let first = true;
  for (const raw of linesOf(content)) {
    const line = structural(raw);
    if (!line) continue;
    if (vttHeader.test(line)) return first ? 'vtt' : 'unknown';
    first = false;
    if (line.includes('-->')) return 'srt';
    if (sbvTiming.test(normalizeCueDigits(line))) return 'sbv';
  }
  return 'unknown';
}

function readTiming(line: string, format: SubtitleFormat): SubtitleCue | undefined {
  const separator = format === 'sbv' ? ',' : '-->';
  if (!line.includes(separator)) return undefined;
  const parts = line.split(separator);
  const [end, ...settings] = (parts[1] ?? '').trim().split(/\s+/);
  const cue: SubtitleCue = { startTime: NaN, endTime: NaN, text: '' };
  try {
    if (parts.length !== 2 || !settings.every(setting => /^\w+:\S+$/.test(setting))) return undefined;
    cue.startTime = parseTimestamp(parts[0]);
    cue.endTime = parseTimestamp(end);
  } catch {
    return undefined;
  }
  if (format === 'vtt') {
    for (const setting of settings) {
      const [key, value] = setting.split(':');
      if (key === 'align' && ['start', 'middle', 'end', 'center', 'left', 'right'].includes(value)) cue.align = value as SubtitleCue['align'];
      if ((key === 'line' || key === 'size') && Number.isFinite(parseFloat(value))) cue[key] = parseFloat(value);
    }
  }
  return cue;
}

/** Time ranges delimit cues even when an exporter omits the blank separator. */
export function parseCueFile(content: string, format: SubtitleFormat): SubtitleData {
  const lines = linesOf(content);
  const cues: SubtitleCue[] = [];
  const metadata: Record<string, string> = {};
  let cue: SubtitleCue | undefined;
  let body: string[] = [];
  let seenCues = 0;
  let prevNumericId: number | undefined;
  const finish = () => {
    if (cue) {
      seenCues += 1;
      prevNumericId = cue.id !== undefined && /^\d+$/.test(cue.id) ? Number(cue.id) : undefined;
      const raw = body.join('\n');
      cue.text = sanitizeText(raw);
      // Skip blank, whitespace-only, and harmless formatting-only spacer cues (including ones wrapped
      // in invisible bidi/zero-width marks, 0 ms clear cues, and long silent gaps) when their timing
      // is finite, non-negative, and non-reversed. Keep invalid timings so validation rejects them,
      // and clear invisible-only text from non-allowlisted stripped markup (e.g. bidi-wrapped <script>)
      // so validation rejects it as empty rather than emitting invisible-only cues.
      const invisibleOnly = structural(cue.text).length === 0;
      const isHarmlessSpacer = invisibleOnly && HARMLESS_FORMATTING_ONLY.test(raw);
      if (invisibleOnly) cue.text = '';
      if (!isHarmlessSpacer || !isValidSpacerTiming(cue)) {
        cues.push(recordCueOrdinal(cue, seenCues));
      }
    }
    body = [];
    cue = undefined;
  };

  let first = 0;
  let header = format === 'vtt';
  if (header) {
    while (first < lines.length && !structural(lines[first])) first++;
    if (!vttHeader.test(structural(lines[first] ?? ''))) throw new Error('Invalid WebVTT file: Missing WEBVTT header');
    first++;
  }
  let blockStart = true;
  let skipBlock = false;
  let id: string | undefined;
  for (let i = first; i < lines.length; i++) {
    const line = structural(lines[i]);
    if (!line) {
      header = false;
      blockStart = true;
      skipBlock = false;
      continue;
    }
    if (skipBlock) continue;
    if (format === 'vtt' && blockStart && /^(?:NOTE(?:\s|$)|STYLE$|REGION$)/.test(line)) {
      finish();
      skipBlock = true;
      continue;
    }
    const timing = readTiming(line, format);
    if (timing) {
      finish();
      cue = timing;
      if (id !== undefined) cue.id = id;
      id = undefined;
      header = false;
    } else if (header) {
      // Split at the first colon (no regex: `\s*(.+)` backtracks polynomially on long runs of spaces)
      const colon = line.indexOf(':');
      const key = colon > 0 ? line.slice(0, colon) : '';
      const value = colon > 0 ? line.slice(colon + 1).trimStart() : '';
      if (key && /^\w+$/.test(key) && value) metadata[key] = value;
    } else {
      // Diagnose a broken range when both sides resemble clocks, or an invalid
      // start follows the next SRT sequence number and leads into a clock.
      // A clock followed by ordinary speech is still part of the current cue.
      const parts = line.split(format === 'sbv' ? ',' : '-->');
      const left = normalizeCueDigits((parts[0] ?? '').trim());
      const right = normalizeCueDigits((parts[1] ?? '').trim());
      const isBrokenSbv = format === 'sbv'
        && ((isSbvClock(left) && (isSbvClock(right) || sbvWeakClock.test(right)))
          || (isSbvClock(right) && sbvWeakClock.test(left)));
      const isBrokenArrow = format !== 'sbv' && clockLike.test(right) && (() => {
        if (clockLike.test(left)) return true;
        const previous = normalizeCueDigits(structural(lines[i - 1] ?? ''));
        return format === 'srt' && /^\d+$/.test(previous)
          && (!cue || (cue.id !== undefined && /^\d+$/.test(cue.id) && Number(previous) === Number(cue.id) + 1));
      })();
      if (parts.length === 2 && (isBrokenSbv || isBrokenArrow)) {
        finish();
        seenCues += 1;
        cues.push(recordCueOrdinal({ startTime: NaN, endTime: NaN, text: line }, seenCues));
        return { cues };
      }
      // An unseparated, unnumbered cue may end in numeric speech. Mid-block (no blank separator),
      // treat a number before a timing line as the next cue ID when the current cue already has
      // text, or when sequential numbering is confirmed either by the prior cue ID or by the next
      // cue's ID (so standalone numeric speech like "1 / 00:00-->00:01 / 2 / 00:01-->00:02 / Next"
      // is preserved, while a blank cue inside a numbered sequence does not leak its successor's ID).
      const hasSequentialFollowingId = (afterTimingIdx: number, expectedId: number): boolean => {
        let atBlockStart = false;
        let inSkippedBlock = false;
        for (let j = afterTimingIdx + 1; j < lines.length; j++) {
          const nextLine = structural(lines[j]);
          if (!nextLine) {
            atBlockStart = true;
            inSkippedBlock = false;
            continue;
          }
          if (inSkippedBlock) continue;
          if (format === 'vtt' && atBlockStart && /^(?:NOTE(?:\s|$)|STYLE$|REGION$)/.test(nextLine)) {
            inSkippedBlock = true;
            continue;
          }
          if (readTiming(nextLine, format)) {
            const beforeTiming = normalizeCueDigits(structural(lines[j - 1] ?? ''));
            return /^\d+$/.test(beforeTiming) && Number(beforeTiming) === expectedId;
          }
          atBlockStart = false;
        }
        return false;
      };
      const isNextTiming = format !== 'sbv' && readTiming(structural(lines[i + 1] ?? ''), format) !== undefined;
      const sequence = format === 'srt' ? normalizeCueDigits(line) : line;
      const sequentialAfterBlank = cue?.id !== undefined
        && /^\d+$/.test(cue.id)
        && Number(sequence) === Number(cue.id) + 1
        && (prevNumericId === Number(cue.id) - 1 || (isNextTiming && hasSequentialFollowingId(i + 1, Number(sequence) + 1)));
      const numbered = /^\d+$/.test(sequence)
        && (blockStart || (cue?.id !== undefined && (body.length > 0 || sequentialAfterBlank)));
      const named = format === 'vtt' && blockStart;
      if (isNextTiming && (numbered || named)) {
        id = numbered ? sequence : line;
      } else if (cue) {
        body.push(lines[i].trim());
      }
    }
    blockStart = false;
  }
  finish();
  // In a mixed file that already has valid positive-duration speech cues, extend isolated
  // zero-duration speech cues (emitted by YouTube/Whisper transitions) to 1 ms so generated
  // WebVTT stays strictly valid (end > start). Wholly zero-duration files still fail validation.
  if (cues.some((c) => c.text.length > 0 && isValidTiming(c))) {
    for (const c of cues) {
      if (c.text.length > 0 && isZeroDurationValidPoint(c)) {
        c.endTime = Math.round(c.startTime * 1000 + 1) / 1000;
        markZeroDurationRepaired(c);
      }
    }
  }
  let longCuesSplit = 0;
  const normalized = cues.flatMap((original, index) => {
    const pieces = splitLongCue(original);
    if (pieces.length > 1) {
      longCuesSplit++;
      const ordinal = cueOrdinal(original, index);
      for (const piece of pieces) recordCueOrdinal(piece, ordinal);
    }
    return pieces;
  });
  return {
    cues: normalized,
    ...(Object.keys(metadata).length > 0 && { metadata }),
    ...(longCuesSplit > 0 && { longCuesSplit }),
  };
}
