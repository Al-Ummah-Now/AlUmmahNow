/**
 * SubRip (.srt) subtitle parser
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

export class SRTParser implements SubtitleParser {
  parse(content: string): SubtitleData {
    return parseCueFile(content, 'srt');
  }

  validate(data: SubtitleData): ValidationResult {
    return validateParsedCues(data);
  }

  toWebVTT(data: SubtitleData): string {
    const lines: string[] = ['WEBVTT', ''];

    data.cues.forEach((cue, index) => {
      // Add cue identifier (optional in WebVTT, but helpful)
      if (cue.id) {
        lines.push(cue.id);
      } else {
        lines.push(`${index + 1}`);
      }

      // Add timing line
      const startTime = formatTimestamp(cue.startTime);
      const endTime = formatTimestamp(cue.endTime);
      lines.push(`${startTime} --> ${endTime}`);

      // Add text (can be multi-line)
      lines.push(cue.text);

      // Add blank line between cues
      lines.push('');
    });

    return lines.join('\n');
  }
}
