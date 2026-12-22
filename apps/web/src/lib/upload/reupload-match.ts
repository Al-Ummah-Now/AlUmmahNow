/**
 * "Upload again" into a failed video: which file to look for, and whether the picked file looks like it.
 *
 * Names are compared as Desktop Studio compares them (ReuploadFolderScanner.Key): compatibility-normalized, lower case,
 * Arabic diacritics and tatweel dropped, the Arabic letters people write either way folded into one
 * (أ إ آ ٱ → ا, ى ی ئ → ي, ة → ه, ؤ → و, ک → ك), Arabic and Persian digits as 0–9, and every run of punctuation,
 * symbols and spaces as one space.
 */
import { formatBytes } from '@al-ummah/shared-types';

/** The file the video was first uploaded with, as the server kept it (each part optional). */
export interface ReuploadExpected {
  /** Its file name ("seerah-ep11.mp4") */
  fileName?: string | null;
  /** Its size in bytes */
  fileSize?: number | null;
  /** The video's title, and its titles in other languages: a file named after the title counts as its name */
  title?: string | null;
  titleLocalized?: Record<string, string | null | undefined> | null;
}

export interface ReuploadFileCheck {
  /** The picked file's name is the original file name or the title (null: nothing to compare with) */
  nameMatches: boolean | null;
  /** The picked file has the size the server kept (null: the size is not known) */
  sizeMatches: boolean | null;
  /** Worth a warning (never a block): the size differs, or the name differs with no same size to vouch for it */
  warn: 'size' | 'name' | null;
}

const FOLD: Record<string, string> = {
  'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا',
  'ى': 'ي', 'ی': 'ي', 'ئ': 'ي',
  'ة': 'ه',
  'ؤ': 'و',
  'ک': 'ك',
};

/** A name as it is matched (see the file's comment). */
export function reuploadNameKey(text: string | null | undefined): string {
  if (!text || !text.trim()) return '';
  let out = '';
  let space = false;
  for (const ch of text.normalize('NFKC')) {
    // Harakat, Quranic marks (combining marks) and tatweel
    if (/\p{M}/u.test(ch) || ch === 'ـ') continue;
    let c = ch;
    const code = ch.codePointAt(0)!;
    if (code >= 0x0660 && code <= 0x0669) c = String(code - 0x0660);
    else if (code >= 0x06f0 && code <= 0x06f9) c = String(code - 0x06f0);
    if (/[\p{L}\p{N}]/u.test(c)) {
      if (space && out.length > 0) out += ' ';
      space = false;
      out += FOLD[c] ?? c.toLowerCase();
    } else {
      space = true;
    }
  }
  return out;
}

/** A file name without its last extension ("a.b.mp4" → "a.b"). */
export function fileStem(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** What to look for: the original file name, else the title. Null when neither is known. */
export function reuploadLookFor(expected: ReuploadExpected): { kind: 'file' | 'title'; text: string } | null {
  const file = expected.fileName?.split(/[\\/]/).pop()?.trim();
  if (file) return { kind: 'file', text: file };
  const title = expected.title?.trim();
  return title ? { kind: 'title', text: title } : null;
}

/** Whether a picked file looks like the video's file (by name and by the size the server kept). */
export function checkReuploadFile(file: { name: string; size: number }, expected: ReuploadExpected): ReuploadFileCheck {
  const names = new Set<string>();
  if (expected.fileName) names.add(reuploadNameKey(fileStem(expected.fileName)));
  for (const t of [expected.title, ...Object.values(expected.titleLocalized ?? {})]) {
    if (t) names.add(reuploadNameKey(t));
  }
  names.delete('');
  const nameMatches = names.size === 0 ? null : names.has(reuploadNameKey(fileStem(file.name)));
  const known = typeof expected.fileSize === 'number' && expected.fileSize > 0 ? expected.fileSize : null;
  const sizeMatches = known === null ? null : known === file.size;
  const warn = sizeMatches === false ? 'size' : nameMatches === false && sizeMatches !== true ? 'name' : null;
  return { nameMatches, sizeMatches, warn };
}

/** A size from a URL parameter: a whole positive number of bytes, else undefined. */
export function parseFileSize(value: string | null | undefined): number | undefined {
  if (!value || !/^\d{1,15}$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 ? n : undefined;
}

/** The video's title in each language, and the language to name the video in. */
export interface ReuploadTitles {
  en: string;
  ar: string;
  shown: 'en' | 'ar';
}

const ARABIC_LETTER = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;

/**
 * Each language's box gets the video's stored title in that language. A video that has only its main title puts it
 * in the box of its script. `shown` is the page's language when it has a title, else the other.
 */
export function reuploadTitles(
  input: { title?: string | null; titleEn?: string | null; titleAr?: string | null },
  pageLang: string,
): ReuploadTitles | null {
  let en = input.titleEn?.trim() ?? '';
  let ar = input.titleAr?.trim() ?? '';
  const title = input.title?.trim() ?? '';
  if (!en && !ar && title) {
    if (ARABIC_LETTER.test(title)) ar = title;
    else en = title;
  }
  if (!en && !ar) return null;
  const own = pageLang === 'ar' ? 'ar' : 'en';
  const shown = (own === 'ar' ? ar : en) ? own : own === 'ar' ? 'en' : 'ar';
  return { en, ar, shown };
}

/** A file size the way Studio shows it ("700 MB", "1.4 GB", «٧٠٠ ميغابايت»): no trailing zeros. */
export function reuploadSizeText(lang: string, bytes: number): string {
  return formatBytes(lang === 'ar' ? 'ar' : 'en', bytes);
}
