/**
 * Chapter validation schemas
 * Zod schemas for validating chapter data
 */

import { CHAPTER_TITLE_MAX, longerThan, TITLE_TOO_LONG } from '../text-limits.ts';
import '../zod-setup.ts';
import * as z from 'zod';

/** One chapter title. Over the cap it is refused with `title_too_long`, never cut. */
const chapterTitle = z.string()
  .refine((value) => !longerThan(value, CHAPTER_TITLE_MAX), { error: TITLE_TOO_LONG })
  .meta({ maxLength: CHAPTER_TITLE_MAX });

export const VideoChapterSchema = z.object({
  id: z.guid(),
  startTime: z.number().min(0),
  endTime: z.number().min(10), // Minimum 10 seconds
  title: chapterTitle.min(1),
  titleLocalized: z.object({
    en: chapterTitle.optional(),
    ar: chapterTitle.optional(),
  }).optional(),
});

export const VideoChapterDataSchema = z.object({
  chapters: z.array(VideoChapterSchema).max(100),
  source: z.enum(['automatic', 'manual', 'imported']),
  parsedAt: z.string().datetime(),
  version: z.number().default(1),
});

// Type inference
export type VideoChapterSchemaType = z.infer<typeof VideoChapterSchema>;
export type VideoChapterDataSchemaType = z.infer<typeof VideoChapterDataSchema>;
