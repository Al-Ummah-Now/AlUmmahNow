/**
 * Subtitle validation utilities
 */

import {
  SubtitleCue,
  SubtitleData,
  ValidationError,
  ValidationResult,
  MAX_SUBTITLE_FILE_SIZE,
} from '@al-ummah/shared-types';
import { cueOrdinal, isValidTiming, overlapWarnings, sanitizeText } from './parser';

export class SubtitleValidator {
  /**
   * Validate timing of all cues
   * @param cues - Array of subtitle cues
   * @returns Array of validation errors
   */
  validateTiming(cues: SubtitleCue[]): ValidationError[] {
    const errors: ValidationError[] = [];

    // Check individual cue timing
    cues.forEach((cue, index) => {
      if (!isValidTiming(cue)) {
        const num = cueOrdinal(cue, index);
        errors.push({
          type: 'timing',
          message: `Invalid timing for cue ${num}: start=${cue.startTime}s, end=${cue.endTime}s`,
          cueIndex: num - 1,
        });
      }
    });

    // Overlaps (including a cue that ends after the next starts) are allowed:
    // they come back from validateSubtitleData as warnings, never errors
    return errors;
  }

  /**
   * Validate content of all cues
   * @param cues - Array of subtitle cues
   * @returns Array of validation errors
   */
  validateContent(cues: SubtitleCue[]): ValidationError[] {
    const errors: ValidationError[] = [];

    if (cues.length === 0) {
      errors.push({
        type: 'content',
        message: 'Subtitle file contains no cues',
      });
      return errors;
    }

    cues.forEach((cue, index) => {
      const num = cueOrdinal(cue, index);
      const cueIndex = num - 1;
      // Check for empty text
      if (!cue.text || cue.text.trim().length === 0) {
        errors.push({
          type: 'content',
          message: `Empty text for cue ${num}`,
          cueIndex,
        });
      }

      // Check text length
      if (cue.text && cue.text.length > 10000) {
        errors.push({
          type: 'content',
          message: `Text too long for cue ${num}: ${cue.text.length} characters (max 10000)`,
          cueIndex,
        });
      }

      // Check for potential XSS
      if (cue.text && this.containsDangerousContent(cue.text)) {
        errors.push({
          type: 'content',
          message: `Cue ${num} contains potentially dangerous content`,
          cueIndex,
        });
      }
    });

    return errors;
  }

  /**
   * Validate file size
   * @param content - Raw subtitle file content
   * @returns True if file size is within limit
   */
  validateFileSize(content: string): boolean {
    const sizeInBytes = new TextEncoder().encode(content).length;
    return sizeInBytes <= MAX_SUBTITLE_FILE_SIZE;
  }

  /**
   * Sanitize subtitle text to prevent XSS
   * @param text - Raw subtitle text
   * @returns Sanitized text
   */
  sanitizeText(text: string): string {
    return sanitizeText(text);
  }

  /**
   * Check if text contains dangerous content
   * @param text - Text to check
   * @returns True if potentially dangerous
   */
  private containsDangerousContent(text: string): boolean {
    // Check for script tags
    if (/<script/i.test(text)) {
      return true;
    }

    // Check for event handlers
    if (/on\w+\s*=/i.test(text)) {
      return true;
    }

    // Check for javascript: protocol
    if (/javascript:/i.test(text)) {
      return true;
    }

    return false;
  }

  /**
   * Comprehensive validation of subtitle data
   * @param data - Parsed subtitle data
   * @returns Validation result
   */
  validateSubtitleData(data: SubtitleData): ValidationResult {
    const timingErrors = this.validateTiming(data.cues);
    const contentErrors = this.validateContent(data.cues);

    const allErrors = [...timingErrors, ...contentErrors];
    const warnings = overlapWarnings(data.cues);

    return {
      valid: allErrors.length === 0,
      errors: allErrors,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}
