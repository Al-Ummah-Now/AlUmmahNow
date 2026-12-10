import type { SubtitleCue, SubtitleData, SubtitleFormat } from '@al-ummah/shared-types';
import { parseTimestamp, sanitizeText } from './parser';

// Ignore invisible formatting marks in structural lines only. Keep them in speech.
const structural = (line: string) => line.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim();
const linesOf = (content: string) => content.trim().split(/\r\n|[\r\n]/);
const sbvTiming = /^-?\d{1,2}:\d{2}:[^\s,]+\s*,/;
const arrowTiming = /^(?:-?\d{1,2}:\S*\s*-->|\S*\s*-->\s*-?\d{1,2}:)/;

export function detectCueFormat(content: string): SubtitleFormat | 'unknown' {
  for (const raw of linesOf(content)) {
    const line = structural(raw);
    if (!line) continue;
    if (/^WEBVTT(?:\s|$)/.test(line)) return 'vtt';
    if (line.includes('-->')) return 'srt';
    if (sbvTiming.test(line)) return 'sbv';
  }
  return 'unknown';
}

function readTiming(line: string, format: SubtitleFormat): SubtitleCue {
  const parts = line.split(format === 'sbv' ? ',' : '-->');
  const [end, ...settings] = (parts[1] ?? '').trim().split(/\s+/);
  const cue: SubtitleCue = { startTime: NaN, endTime: NaN, text: '' };
  try {
    if (parts.length !== 2 || !settings.every(setting => /^\w+:\S+$/.test(setting))) return cue;
    cue.startTime = parseTimestamp(parts[0]);
    cue.endTime = parseTimestamp(end);
  } catch {
    // The format validator reports the cue number for unreadable timestamps.
    return cue;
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
  const finish = () => {
    if (cue) {
      cue.text = sanitizeText(body.join('\n'));
      cues.push(cue);
    }
    body = [];
    cue = undefined;
  };

  let first = 0;
  let header = format === 'vtt';
  if (header) {
    while (first < lines.length && !structural(lines[first])) first++;
    if (!/^WEBVTT(?:\s|$)/.test(structural(lines[first] ?? ''))) throw new Error('Invalid WebVTT file: Missing WEBVTT header');
    first++;
  }
  let blockStart = true;
  let skipBlock = false;
  let id: string | undefined;
  const timing = format === 'sbv' ? sbvTiming : arrowTiming;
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
    if (timing.test(line) || (format !== 'sbv' && blockStart && line.includes('-->'))) {
      finish();
      cue = readTiming(line, format);
      if (id !== undefined) cue.id = id;
      id = undefined;
      header = false;
    } else if (header) {
      const match = /^(\w+):\s*(.+)$/.exec(line);
      if (match) metadata[match[1]] = match[2];
    } else {
      // An unseparated, unnumbered cue may end in numeric speech. Treat a
      // number as the next index mid-block only in an already numbered track.
      const numbered = /^\d+$/.test(line) && (blockStart || (cue?.id !== undefined && body.length > 0));
      const named = format === 'vtt' && blockStart;
      if (format !== 'sbv' && (numbered || named) && timing.test(structural(lines[i + 1] ?? ''))) {
        id = line;
      } else if (cue) {
        body.push(lines[i].trim());
      }
    }
    blockStart = false;
  }
  finish();
  return Object.keys(metadata).length ? { cues, metadata } : { cues };
}
