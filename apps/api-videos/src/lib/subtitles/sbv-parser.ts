/**
 * SubViewer (.sbv) subtitle parser
 * YouTube's simple subtitle format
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

export class SBVParser implements SubtitleParser {
  parse(content: string): SubtitleData {
    return parseCueFile(content, 'sbv');
  }

  validate(data: SubtitleData): ValidationResult {
    return validateParsedCues(data);
  }

  toWebVTT(data: SubtitleData): string {
    const lines: string[] = ['WEBVTT', ''];

    data.cues.forEach((cue, index) => {
      // Add cue identifier
      lines.push(`${index + 1}`);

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
