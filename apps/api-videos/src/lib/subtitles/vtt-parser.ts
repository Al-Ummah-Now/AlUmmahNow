/**
 * WebVTT (.vtt) subtitle parser
 */

import {
  SubtitleData,
  ValidationResult,
  ValidationError,
} from '@al-ummah/shared-types';
import {
  SubtitleParser,
  cueOrdinal,
  formatTimestamp,
  isValidTiming,
  overlapWarnings,
} from './parser';
import { parseCueFile } from './cue-file';

export class VTTParser implements SubtitleParser {
  parse(content: string): SubtitleData {
    return parseCueFile(content, 'vtt');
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
      const num = cueOrdinal(cue, index);
      const cueIndex = num - 1;
      // Check timing validity
      if (!isValidTiming(cue)) {
        errors.push({
          type: 'timing',
          message: `Invalid timing for cue ${num}: start=${cue.startTime}s, end=${cue.endTime}s`,
          cueIndex,
        });
      }

      // Check text content
      if (!cue.text || cue.text.trim().length === 0) {
        errors.push({
          type: 'content',
          message: `Empty text for cue ${num}`,
          cueIndex,
        });
      }

      // Check text length (max 10000 characters per cue)
      if (cue.text && cue.text.length > 10000) {
        errors.push({
          type: 'content',
          message: `Text too long for cue ${num}: ${cue.text.length} characters (max 10000)`,
          cueIndex,
        });
      }
    });

    // Overlapping cues are kept as written and only warned about
    const warnings = overlapWarnings(data.cues);

    return {
      valid: errors.length === 0,
      errors,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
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
