/**
 * The language part of an audio track's line in the review queue (wiki AUN-MULTI-AUDIO): the
 * language named in the page's language, or nothing when the track's label already says it
 * (a label is usually the language's own name, e.g. "English" or «العربية»).
 */
import { defaultAudioTrackLabel, formatLanguageName } from '@al-ummah/shared-types';

export function audioTrackLanguageName(code: string, label: string, locale: string): string | null {
  const name = formatLanguageName(locale, code);
  const own = defaultAudioTrackLabel(code);
  const same = (a: string) => a.trim().toLocaleLowerCase() === label.trim().toLocaleLowerCase();
  return same(name) || same(own) ? null : name;
}
