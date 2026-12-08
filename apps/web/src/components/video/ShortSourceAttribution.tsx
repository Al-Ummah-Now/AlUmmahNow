'use client';

/**
 * "From <full video> at 12:34" under a Short cut from a longer video (wiki AUN-SHORTS-EXTRACT
 * SE-10). The API serves `sourceVideo` only while the creator asked for the link and that video is
 * public or unlisted, so nothing here decides visibility: no attribution, nothing rendered.
 */
import { Film } from 'lucide-react';
import Link from '@/components/common/AppLink';
import { formatClock, type VideoSourceAttribution } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';

/** The full video's watch page at the moment the Short starts. */
export function shortSourceHref(lang: string, source: Pick<VideoSourceAttribution, 'id' | 'startSec'>): string {
  const t = Math.max(0, Math.floor(Number.isFinite(source.startSec) ? source.startSec : 0));
  return `/${lang}/video/${encodeURIComponent(source.id)}?t=${t}`;
}

export function ShortSourceAttribution({ source }: { source?: VideoSourceAttribution | null }) {
  const { t, lang } = useLanguage();
  if (!source?.id) return null;
  const time = formatClock(lang, source.startSec);
  const fill = (template: string) => template.replace('{title}', () => source.title).replace('{time}', () => time);
  return (
    <Link
      href={shortSourceHref(lang, source)}
      data-testid="short-source-attribution"
      aria-label={fill(t.video.shortSourceAria)}
      className="mt-2 inline-flex min-h-11 max-w-full items-center gap-2 rounded-full bg-muted px-3 py-1 text-sm text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Film aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className="truncate">{fill(t.video.shortSource)}</span>
    </Link>
  );
}
