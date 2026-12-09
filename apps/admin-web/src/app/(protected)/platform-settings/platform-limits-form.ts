/**
 * Form checks for Platform settings → Community post uploads (#1430), kept apart from the client
 * component so they can be tested without React.
 */
import { parseDigits, type CommunityUploadSizes } from '@al-ummah/shared-types';

/** The first problem with the typed sizes, or null (whole MB within the range). */
export function checkCommunityUploadInput(
  imageText: string,
  gifText: string,
  range: { min: number; max: number },
): { ok: true; value: CommunityUploadSizes } | { ok: false; field: 'imageMb' | 'gifMb' } {
  const read = (text: string) => {
    const trimmed = parseDigits(text.trim());
    if (!/^\d+$/.test(trimmed)) return null;
    const v = Number(trimmed);
    return v >= range.min && v <= range.max ? v : null;
  };
  const imageMb = read(imageText);
  if (imageMb === null) return { ok: false, field: 'imageMb' };
  const gifMb = read(gifText);
  if (gifMb === null) return { ok: false, field: 'gifMb' };
  return { ok: true, value: { imageMb, gifMb } };
}
