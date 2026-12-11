/**
 * SubRip (.srt) subtitle parser
 */

import {
  SubtitleData,
  ValidationResult,
  ValidationError,
} from '@al-ummah/shared-types';
import {
  SubtitleParser,
  formatTimestamp,
  isValidTiming,
  overlapWarnings,
} from './parser';
import { parseCueFile } from './cue-file';

export class SRTParser implements SubtitleParser {
  parse(content: string): SubtitleData {
    return parseCueFile(content, 'srt');
  }

  validate(data: SubtitleData): ValidationResult {
    const errors: ValidationError[] = [];

    // Check if empty
    if (data.cues.length === 0) {
      errors.push({
        type: 'content',
        message: 'Subtitle file contains no cues',
      });
      return { valid: false, errors };
    }

    // Validate each cue
    data.cues.forEach((cue, index) => {
      // Check timing validity
      if (!isValidTiming(cue)) {
        errors.push({
          type: 'timing',
          message: `Invalid timing for cue ${index + 1}: start=${cue.startTime}s, end=${cue.endTime}s`,
          cueIndex: index,
        });
      }

      // Check text content
      if (!cue.text || cue.text.trim().length === 0) {
        errors.push({
          type: 'content',
          message: `Empty text for cue ${index + 1}`,
          cueIndex: index,
        });
      }

      // Check text length (max 10000 characters per cue)
      if (cue.text && cue.text.length > 10000) {
        errors.push({
          type: 'content',
          message: `Text too long for cue ${index + 1}: ${cue.text.length} characters (max 10000)`,
          cueIndex: index,
        });
      }
    });

    // Overlapping cues are kept as written and only warned about, as in WebVTT
    const warnings = overlapWarnings(data.cues);

    return {
      valid: errors.length === 0,
      errors,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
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
