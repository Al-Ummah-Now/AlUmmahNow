import {
  detectCueFormat, formatTimestamp, MAX_SUBTITLE_FILE_SIZE, MAX_SUBTITLE_FILE_SIZE_MB, parseCueFile, validateParsedCues,
} from '@al-ummah/shared-types/subtitle-parser';
import type { SubtitleValidationResult } from './subtitles-types';

export async function validateSubtitleFile(file: File): Promise<SubtitleValidationResult> {
  const invalid = (error: string, problem?: SubtitleValidationResult['problem']): SubtitleValidationResult => ({ valid: false, errors: [error], warnings: [], ...(problem ? { problem } : {}) });
  if (!/\.(vtt|srt|sbv)$/i.test(file.name)) return invalid('Supported subtitle formats are SRT, VTT and SBV', 'type');
  // File.text() strips an optional UTF-8 BOM, as it does on the upload endpoint.
  if (file.size > MAX_SUBTITLE_FILE_SIZE + 3) return invalid(`Subtitle file exceeds ${MAX_SUBTITLE_FILE_SIZE_MB} MiB of UTF-8 text`, 'size');
  const content = await file.text();
  if (new TextEncoder().encode(content).length > MAX_SUBTITLE_FILE_SIZE) return invalid(`Subtitle file exceeds ${MAX_SUBTITLE_FILE_SIZE_MB} MiB of UTF-8 text`, 'size');
  if (content.includes('\0')) return invalid('Caption contains NUL bytes. Save it as UTF-8 text.', 'text');
  const format = detectCueFormat(content);
  if (format === 'unknown') return invalid('Expected SRT, VTT or SBV subtitle cues', 'cues');
  try {
    const data = parseCueFile(content, format);
    const result = validateParsedCues(data);
    return {
      valid: result.valid,
      errors: result.errors.map(e => e.message),
      warnings: (result.warnings ?? []).map(e => e.message),
      preview: data.cues.slice(0, 5).map(cue => ({
        startTime: formatTimestamp(cue.startTime), endTime: formatTimestamp(cue.endTime), text: cue.text,
      })),
    };
  } catch (error) {
    return invalid(error instanceof Error ? error.message : 'Invalid subtitle file');
  }
}
