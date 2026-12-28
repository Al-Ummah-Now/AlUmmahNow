/**
 * The title of a Home section whose type an installed app may not know (docs/specs/CHANNEL-SECTIONS.md, "Title").
 *
 * A section without a title of its own is stored as "<type> section", and every client shows its own word for the
 * type instead. An app from before the type has no such word: it would show the channel's name, or "Videos", over
 * the section. So a native app gets a title it can show as it is, in its language, and `titleLocalized` with both.
 */
import { CHANNEL_SECTIONS_AR, CHANNEL_SECTIONS_EN, CLIENT_HEADER } from '@al-ummah/shared-types';

const TYPE = 'collaborations';
const TITLES = { en: CHANNEL_SECTIONS_EN.labels[TYPE], ar: CHANNEL_SECTIONS_AR.labels[TYPE] };

type Titled = { type?: unknown; title?: unknown; canEdit?: unknown };

/** The answer of /sections/populated for who asked. It runs after the kept copy, which is the same for everyone. */
export function withReadableTitles<T extends { result: { sections: unknown[] } }>(body: T, headers: Headers): T {
  if (!headers.get(CLIENT_HEADER)) return body;
  const lang = (headers.get('X-App-Locale') ?? headers.get('Accept-Language') ?? '').toLowerCase().startsWith('ar') ? 'ar' : 'en';
  const sections = body.result.sections.map((section) => {
    const { type, title, canEdit } = section as Titled;
    // An editor's form would save the word as the section's own title
    if (type !== TYPE || canEdit || (title && title !== `${TYPE} section`)) return section;
    return { ...(section as object), title: TITLES[lang], titleLocalized: TITLES };
  });
  return { ...body, result: { ...body.result, sections } };
}
