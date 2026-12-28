'use client';

/** The video's caption versions, newest first: what each is, whether viewers get it, and its id to copy. */
import type { AdminCaptionVersion } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { fillNodes } from '@/components/audit/fill';
import { Chip, SectionCard, type ChipTone } from '@/components/content/parts';
import { CellValue } from '@/components/list/Cell';
import { LocalTime } from '@/components/LocalTime';
import { languageName } from '@/app/(protected)/errors/ui';

type Shown = 'published' | AdminCaptionVersion['state'];
const TONE: Record<Shown, ChipTone> = { published: 'good', ready: 'neutral', in_progress: 'info', failed: 'bad' };

export function CaptionVersionsCard({ versions }: { versions: AdminCaptionVersion[] }) {
  const { t, locale } = useLanguage();
  const errorText = (code: string | undefined) => {
    const key = `imports.captionErrors.${code}` as MessageKey;
    const text = t(key);
    return text === key ? t('imports.captionErrors.failed') : text;
  };
  return (
    <SectionCard help="videos.captions" title={t('captionVersions.title')} id="video-captions" testId="video-captions">
      {versions.length === 0 && <p className="text-sm text-fg-muted">{t('captionVersions.none')}</p>}
      <ul className="divide-y divide-border">
        {versions.map((v) => {
          const shown: Shown = v.published ? 'published' : v.state;
          const wrote = [v.provider, v.model].filter(Boolean).join(' · ');
          return (
            <li key={v.id} className="py-3 first:pt-0 last:pb-0 text-sm" data-testid="caption-version" data-version-id={v.id} data-state={shown}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium text-fg">{t('captionVersions.name', { language: languageName(v.language, locale), number: formatNumber(v.number, locale) })}</span>
                <Chip tone={TONE[shown]} help="videos.captions">{t(`captionVersions.states.${shown}`)}</Chip>
              </div>
              <p className="mt-1 text-fg-muted">
                {t(`captionVersions.kinds.${v.kind}`)}
                {v.sourceLanguage && (
                  <span className="block text-xs">
                    {v.sourceNumber
                      ? t('captionVersions.from', { language: languageName(v.sourceLanguage, locale), number: formatNumber(v.sourceNumber, locale) })
                      : t('captionVersions.fromLanguage', { language: languageName(v.sourceLanguage, locale) })}
                  </span>
                )}
              </p>
              {v.state === 'failed' && <p className="text-xs text-danger-fg">{errorText(v.error)}</p>}
              {wrote && <CellValue value={wrote} className="aun-cell-wrap block text-xs text-fg-muted" />}
              <p className="text-xs text-fg-muted">
                {fillNodes(t(v.createdBy ? 'captionVersions.createdBy' : 'captionVersions.created'), { when: <LocalTime key="when" value={v.createdAt} withTime />, who: <bdi key="who">{v.createdBy?.name}</bdi> })}
              </p>
              <p className="flex items-center gap-1 text-xs text-fg-muted">
                {t('captionVersions.id')} <CellValue value={v.id} kind="id" className="text-xs" testId="caption-version-id" />
              </p>
            </li>
          );
        })}
      </ul>
    </SectionCard>
  );
}
