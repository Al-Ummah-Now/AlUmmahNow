/**
 * WebVTT (.vtt) subtitle parser
 */

import { validateParsedCues } from '@al-ummah/shared-types/subtitle-parser';
import type {
  SubtitleData,
  ValidationResult,
} from '@al-ummah/shared-types';
import {
  SubtitleParser,
  formatTimestamp,
} from './parser';
import { parseCueFile } from './cue-file';

export class VTTParser implements SubtitleParser {
  parse(content: string): SubtitleData {
    return parseCueFile(content, 'vtt');
  }

  validate(data: SubtitleData): ValidationResult {
    return validateParsedCues(data);
  }

  toWebVTT(data: SubtitleData): string {
    const lines: string[] = ['WEBVTT'];

    // Add metadata if present
    if (data.metadata) {
      Object.entries(data.metadata).forEach(([key, value]) => {
        lines.push(`${key}: ${value}`);
      });
    }

    lines.push('');

    data.cues.forEach((cue, index) => {
      // Add cue identifier (optional in WebVTT)
      if (cue.id) {
        lines.push(cue.id);
      }

      // Add timing line
      const startTime = formatTimestamp(cue.startTime);
      const endTime = formatTimestamp(cue.endTime);
      let timingLine = `${startTime} --> ${endTime}`;

      // Add cue settings if present
      const settings: string[] = [];
      if (cue.align) settings.push(`align:${cue.align}`);
      if (cue.line !== undefined) settings.push(`line:${cue.line}%`);
      if (cue.size !== undefined) settings.push(`size:${cue.size}%`);
      if (settings.length > 0) {
        timingLine += ' ' + settings.join(' ');
      }

      lines.push(timingLine);

      // Add text (can be multi-line)
      lines.push(cue.text);

      // Add blank line between cues
      lines.push('');
    });

    return lines.join('\n');
  }
}
