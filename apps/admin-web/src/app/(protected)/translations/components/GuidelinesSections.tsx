'use client';

/**
 * Which sections of the public community guidelines page visitors see, one switch each for both languages.
 * Shown above the texts while the communityGuidelines section is open. A switch acts at once and offers Undo;
 * only super admins may change one (admin-api checks it).
 */
import { useEffect, useState } from 'react';
import { COMMUNITY_GUIDELINES_AR, COMMUNITY_GUIDELINES_EN, COMMUNITY_GUIDELINES_SECTIONS, type CommunityGuidelinesSection } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, cardClass } from '@/components/ui';
import { Switch } from '@/components/Switch';
import { HelpCard } from '@/components/help/HelpCard';
import { SETTING_SECTION_CLASS } from '@/components/settings';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { getGuidelinesSections, setGuidelinesSection } from '@/lib/api/guidelinesSections';
import type { ActionResult } from '@/lib/api/errors';
import { AdminClientError } from '@/lib/list/api-client';
import { describeActionError } from '@/lib/list/describe-error';
import { logger } from '@/lib/logger-client';

async function dataOf<T>(call: Promise<ActionResult<T>>): Promise<T> {
  const result = await call;
  if (!result.ok) throw new AdminClientError(result.error, result.status, result.code);
  return result.data;
}

export function GuidelinesSections() {
  const { t, locale } = useLanguage();
  const undoable = useUndoableAction();
  const [view, setView] = useState<{ hidden: CommunityGuidelinesSection[]; canEdit: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headings = (locale === 'ar' ? COMMUNITY_GUIDELINES_AR : COMMUNITY_GUIDELINES_EN).sections;

  useEffect(() => {
    let gone = false;
    dataOf(getGuidelinesSections())
      .then((next) => !gone && setView(next))
      .catch((e: unknown) => {
        logger.warn('[translations] Guidelines sections could not be read', { error: e instanceof Error ? e.message : String(e) });
        if (!gone) setError(t('translations.guidelines.loadFailed'));
      });
    return () => {
      gone = true;
    };
  }, [t]);

  const set = async (section: CommunityGuidelinesSection, hide: boolean) => {
    const { hidden } = await dataOf(setGuidelinesSection(section, hide));
    setView((v) => (v ? { ...v, hidden } : v));
  };

  const change = async (section: CommunityGuidelinesSection, show: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await undoable.run({
        action: () => set(section, !show),
        undo: () => set(section, show),
        message: t(show ? 'translations.guidelines.shown' : 'translations.guidelines.hidden', { section: headings[section].heading }),
      });
    } catch (e) {
      logger.warn('[translations] Guidelines section change failed', { section, error: e instanceof Error ? e.message : String(e) });
      setError(describeActionError(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <HelpCard help="translations.guidelines" id="guidelines-sections" className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`} aria-labelledby="guidelines-sections-title" data-testid="guidelines-sections">
      <h2 id="guidelines-sections-title" className="text-lg font-semibold text-fg">{t('translations.guidelines.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('translations.guidelines.intro')}</p>
      {error && <ErrorAlert testId="guidelines-sections-error">{error}</ErrorAlert>}
      {view && !view.canEdit && <p className="mt-2 text-sm text-fg-muted" data-testid="guidelines-sections-read-only">{t('translations.guidelines.readOnly')}</p>}
      {view && (
        <div className="mt-4 space-y-3">
          {COMMUNITY_GUIDELINES_SECTIONS.map((section) => (
            <Switch
              key={section}
              setting={`guidelines-sections.${section}`}
              label={headings[section].heading}
              checked={!view.hidden.includes(section)}
              disabled={!view.canEdit || busy}
              onChange={(on) => void change(section, on)}
              testId={`guidelines-section-${section}`}
            />
          ))}
        </div>
      )}
    </HelpCard>
  );
}
