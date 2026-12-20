'use client';

import { longerThan, POST_TITLE_MAX, TITLE_TOO_LONG } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { apiErrorMessage } from '@/lib/brand';

/** Under a post's title field, as it is typed: the title is over the cap. Nothing while it fits. */
export function PostTitleError({ id, title }: { id: string; title: string }) {
  const { lang } = useLanguage();
  if (!longerThan(title.trim(), POST_TITLE_MAX)) return null;
  return <p id={id} role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid="post-title-error">{apiErrorMessage(TITLE_TOO_LONG, 400, lang)}</p>;
}
