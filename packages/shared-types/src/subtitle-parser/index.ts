import type { SubtitleData, ValidationError, ValidationResult } from '../subtitle.ts';
import { cueOrdinal, isValidTiming, overlapWarnings } from './parser.ts';
export * from './parser.ts';
export * from './cue-file.ts';
export { MAX_SUBTITLE_FILE_SIZE, normalizeSubtitleLanguage } from '../subtitle.ts';

export function validateParsedCues(data: SubtitleData): ValidationResult {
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

  // Overlapping cues are kept as written and only warned about, as in WebVTT
  const warnings = overlapWarnings(data.cues);

  return {
    valid: errors.length === 0,
    errors,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
