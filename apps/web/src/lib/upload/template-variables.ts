/**
 * Template Variable Processing (Client-Side)
 *
 * Utilities for processing template variables in upload defaults.
 * This file contains synchronous, client-side functions.
 */

import { UploadTemplate, VideoCategory, formatDate, formatDateTime, formatTime, localizeDigits } from '@al-ummah/shared-types';
import { getHijriMonthName, gregorianToHijri } from '@/components/calendar/utils/hijriConverter';
import { channelLabel } from '@/lib/channel-name';
import { englishOf } from '@/lib/localized-input';

/**
 * Context for processing template variables
 */
export interface VariableContext {
  /** The channel's default name, and its names per language */
  channelName?: string;
  channelNameLocalized?: Record<string, string>;
  uploaderName?: string;
  videoTitle?: string;
  videoDuration?: string;
  uploadDate?: string;
  // User-provided values for prompts
  episode?: string;
  season?: string;
  part?: string;
  seriesName?: string;
  surah?: string;
  ayah?: string;
  juz?: string;
}

/**
 * Processed video metadata from template
 */
export interface ProcessedMetadata {
  title: string;
  titleLocalized?: { en?: string; ar?: string };
  description?: string;
  descriptionLocalized?: { en?: string; ar?: string };
  tags?: string[];
  category?: VideoCategory;
  visibility?: 'public' | 'private' | 'unlisted';
  language?: 'en' | 'ar' | 'ur' | 'fr';
}

/**
 * Process template variables and return video metadata.
 *
 * Dates and numbers have the digits of the field they fill: ٠–٩ in an Arabic title or description, 0–9 in an
 * English one. What a person typed (the episode, the video's title) stays as typed. A weekday, a month name and
 * the channel's name are in the field's language too. The Hijri date is the Umm al-Qura one of the same day, from the
 * website's calendar: a browser's own table can be a day away from it. Studio for desktop fills templates the same way
 * (AlUmmahNowDesktop UploadTemplateFill.cs): change both together.
 */
export function processTemplateVariables(
  template: UploadTemplate,
  context: VariableContext
): ProcessedMetadata {
  const now = new Date();
  const hijri = hijriDateOf(now);
  const input = (value: string | undefined) => value?.trim() ?? '';

  // Variable replacement map, for a field in `lang`
  const variablesIn = (lang: 'en' | 'ar', digits = (text: string) => localizeDigits(lang, text)): Record<string, string> => ({
    // Date/Time
    // The locale is explicit, so every browser agrees
    '{{date}}': digits(formatDate('en-US', now, {})),
    '{{time}}': digits(formatTime('en-US', now, { timeStyle: 'medium' })),
    '{{datetime}}': digits(formatDateTime('en-US', now, { dateStyle: 'short', timeStyle: 'medium' })),
    '{{year}}': digits(now.getFullYear().toString()),
    '{{month}}': digits((now.getMonth() + 1).toString().padStart(2, '0')),
    '{{day}}': digits(now.getDate().toString().padStart(2, '0')),
    '{{weekday}}': formatDate(lang === 'ar' ? 'ar' : 'en-US', now, { weekday: 'long' }),

    // Islamic dates
    '{{hijri_date}}': hijri ? digits(`${hijri.day}/${hijri.month}/${hijri.year}`) : '',
    '{{hijri_year}}': hijri ? digits(hijri.year.toString()) : '',
    '{{hijri_month}}': hijri ? getHijriMonthName(hijri.month, lang) : '',
    '{{islamic_month}}': hijri ? getHijriMonthName(hijri.month, lang) : '',

    // Episode/Series
    '{{episode}}': input(context.episode),
    '{{season}}': input(context.season),
    '{{series_name}}': input(context.seriesName),
    '{{part}}': input(context.part),

    // Quran
    '{{surah}}': input(context.surah),
    '{{ayah}}': input(context.ayah),
    '{{juz}}': input(context.juz),

    // Channel
    '{{channel_name}}': channelLabel(context, lang),
    '{{uploader_name}}': context.uploaderName || '',

    // Video
    '{{video_title}}': context.videoTitle || '',
    '{{video_duration}}': digits(context.videoDuration || ''),
    '{{upload_date}}': digits(context.uploadDate || formatDate('en-US', now, {})),
  });
  const variables = { en: variablesIn('en'), ar: variablesIn('ar') };

  // Replace variables in text
  const replaceVariables = (text: string | undefined, lang: 'en' | 'ar'): string => {
    if (!text) return '';
    let result = text;
    // Plain string replacement: no regex built from the key, and a value with
    // '$&', '$1' or '$$' (a title, a channel name) is inserted as typed.
    Object.entries(variables[lang]).forEach(([key, value]) => {
      result = value ? result.split(key).join(value) : withoutGap(result, key);
    });
    return result;
  };

  // The plain field is English, unless it only repeats the Arabic (a template saved in Arabic only)
  const plainLang = (plain: string | undefined, localized: { en?: string; ar?: string } | undefined) =>
    englishOf(plain, localized) ? 'en' : 'ar';

  // Process template fields
  return {
    title: replaceVariables(template.template.title, plainLang(template.template.title, template.template.titleLocalized)),
    titleLocalized: template.template.titleLocalized
      ? {
          en: replaceVariables(template.template.titleLocalized.en, 'en'),
          ar: replaceVariables(template.template.titleLocalized.ar, 'ar'),
        }
      : undefined,
    description: replaceVariables(template.template.description, plainLang(template.template.description, template.template.descriptionLocalized)),
    descriptionLocalized: template.template.descriptionLocalized
      ? {
          en: replaceVariables(template.template.descriptionLocalized.en, 'en'),
          ar: replaceVariables(template.template.descriptionLocalized.ar, 'ar'),
        }
      : undefined,
    tags: template.template.tags,
    category: template.template.category,
    visibility: template.template.visibility,
    language: template.template.language,
  };
}

/** The Hijri date of a local day, or null outside the calendar's table (1356 to 1500 AH). */
function hijriDateOf(date: Date) {
  const hijri = gregorianToHijri(date);
  return Number.isNaN(hijri.year) || Number.isNaN(hijri.day) ? null : hijri;
}

/** The characters beside an empty variable that go with it, and the marks that need no space inside them. */
const isGap = (char: string | undefined) => char === ' ' || char === '\t';
const OPENING_MARKS = '([{«';
const CLOSING_MARKS = '.,;:!?)]}»،؛؟';

/**
 * Removes an empty variable and the spaces beside it, keeping one between two words:
 * "at {{x}} on" is "at on", "by {{x}}." is "by.", "{{x}} - talk" is "- talk".
 */
function withoutGap(text: string, key: string): string {
  let result = text;
  for (let at = result.indexOf(key); at >= 0; at = result.indexOf(key)) {
    let start = at;
    let end = at + key.length;
    while (isGap(result[start - 1])) start -= 1;
    while (isGap(result[end])) end += 1;
    const before = result.slice(0, start);
    const after = result.slice(end);
    const spaced = end - start > key.length;
    const betweenWords = /\S$/.test(before) && !OPENING_MARKS.includes(before.slice(-1))
      && /^\S/.test(after) && !CLOSING_MARKS.includes(after[0]);
    result = `${before}${spaced && betweenWords ? ' ' : ''}${after}`;
  }
  return result;
}

/**
 * Template variable definition
 */
export interface TemplateVariable {
  name: string;
  variable: string;
  description: string;
  example: string;
  category: 'datetime' | 'islamic' | 'episode' | 'quran' | 'channel' | 'video';
  requiresInput?: boolean;
}

/**
 * All available template variables
 */
export const TEMPLATE_VARIABLES: TemplateVariable[] = [
  // Date/Time
  { name: 'Date', variable: '{{date}}', description: 'Current date', example: '11/20/2025', category: 'datetime' },
  { name: 'Time', variable: '{{time}}', description: 'Current time', example: '2:30 PM', category: 'datetime' },
  { name: 'Date & Time', variable: '{{datetime}}', description: 'Current date and time', example: '11/20/2025 2:30 PM', category: 'datetime' },
  { name: 'Year', variable: '{{year}}', description: 'Current year', example: '2025', category: 'datetime' },
  { name: 'Month', variable: '{{month}}', description: 'Current month (number)', example: '11', category: 'datetime' },
  { name: 'Day', variable: '{{day}}', description: 'Current day', example: '20', category: 'datetime' },
  { name: 'Weekday', variable: '{{weekday}}', description: 'Day of week', example: 'Wednesday', category: 'datetime' },

  // Islamic
  { name: 'Hijri Date', variable: '{{hijri_date}}', description: 'Current Hijri date', example: '7/5/1447', category: 'islamic' },
  { name: 'Hijri Year', variable: '{{hijri_year}}', description: 'Current Hijri year', example: '1447', category: 'islamic' },
  { name: 'Hijri Month', variable: '{{hijri_month}}', description: 'Current Hijri month name', example: 'Ramadan', category: 'islamic' },
  { name: 'Islamic Month', variable: '{{islamic_month}}', description: 'Current Islamic month name', example: 'Ramadan', category: 'islamic' },

  // Episode/Series
  { name: 'Episode', variable: '{{episode}}', description: 'Episode number', example: '12', category: 'episode', requiresInput: true },
  { name: 'Season', variable: '{{season}}', description: 'Season number', example: '2', category: 'episode', requiresInput: true },
  { name: 'Series Name', variable: '{{series_name}}', description: 'Name of the series', example: 'Islamic History', category: 'episode', requiresInput: true },
  { name: 'Part', variable: '{{part}}', description: 'Part number', example: '3', category: 'episode', requiresInput: true },

  // Quran
  { name: 'Surah', variable: '{{surah}}', description: 'Surah name or number', example: 'Al-Fatiha', category: 'quran', requiresInput: true },
  { name: 'Ayah', variable: '{{ayah}}', description: 'Ayah number', example: '1-7', category: 'quran', requiresInput: true },
  { name: 'Juz', variable: '{{juz}}', description: 'Juz number', example: '1', category: 'quran', requiresInput: true },

  // Channel
  { name: 'Channel Name', variable: '{{channel_name}}', description: 'Your channel name', example: 'My Channel', category: 'channel' },
  { name: 'Uploader Name', variable: '{{uploader_name}}', description: 'Your name', example: 'Sheikh Ahmad', category: 'channel' },

  // Video
  { name: 'Video Title', variable: '{{video_title}}', description: 'Video title', example: 'Friday Sermon', category: 'video' },
  { name: 'Video Duration', variable: '{{video_duration}}', description: 'Video duration', example: '45:30', category: 'video' },
  { name: 'Upload Date', variable: '{{upload_date}}', description: 'Upload date', example: '11/20/2025', category: 'video' },
];
