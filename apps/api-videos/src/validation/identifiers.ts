import { z } from 'zod';
import { SUBTITLE_TRACK_SOURCES } from '@al-ummah/shared-types';

/** Application IDs occupy one component in object keys, URLs and headers. */
export const RecordId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

/** Which of a language's two tracks (shared-types SubtitleTrackSource); the creator's, else the machine's, when left out. */
export const SubtitleTrackParam = z.enum(SUBTITLE_TRACK_SOURCES).optional().describe("Which track of the language: the creator's own or the machine one. Left out: the creator's, else the machine's");

/** Language tags occupy one component of a caption object's filename. */
export const SubtitleLanguage = z.string().max(35).regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);
