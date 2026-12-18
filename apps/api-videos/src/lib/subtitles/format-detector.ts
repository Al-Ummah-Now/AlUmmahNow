/**
 * Subtitle format detection utility
 */

import { SubtitleFormat } from '@al-ummah/shared-types';

export { detectCueFormat as detectFormat } from './cue-file';

/**
 * Validate that the detected format is supported
 * @param format - Detected format
 * @returns True if format is supported
 */
export function isSupportedFormat(format: string): format is SubtitleFormat {
  return format === 'vtt' || format === 'srt' || format === 'sbv';
}

/**
 * Get file extension for format
 * @param format - Subtitle format
 * @returns File extension (e.g., '.vtt')
 */
export function getFileExtension(format: SubtitleFormat): string {
  return `.${format}`;
}

/**
 * Get MIME type for format
 * @param format - Subtitle format
 * @returns MIME type
 */
export function getMimeType(format: SubtitleFormat): string {
  switch (format) {
    case 'vtt':
      return 'text/vtt';
    case 'srt':
      return 'text/plain';
    case 'sbv':
      return 'text/plain';
    default:
      return 'text/plain';
  }
}
