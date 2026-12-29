'use client';

/** Super admins: which pipelines have Retry and Cancel. One pipeline at a time is how they are rolled out (docs/admin/JOBS-DASHBOARD.md, Actions). */
import { useEffect, useState } from 'react';
import { JOB_PIPELINES, type JobActionSettings } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { HelpCard } from '@/components/help/HelpCard';
import { PageSave, RelatedSettings, SETTING_SECTION_CLASS, focusSettingAnchor, readFocusAnchor, settingAnchorId } from '@/components/settings';
import { linkClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { reportError } from '@/lib/errors/reporter';
import { pipelineText } from '@/lib/jobs/words';
import { AdminClientError, jobsRequest } from '@/lib/list/api-client';
import { panelClass } from './parts';
import { apiErrorMessage } from '@/lib/brand';

export function ActionSettings({ settings, onSaved }: { settings: JobActionSettings; onSaved: (s: JobActionSettings) => void }) {
  const { t, locale } = useLanguage();
  const [chosen, setChosen] = useState(settings.pipelines);
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState<string | null>(null);
  const changed = JOB_PIPELINES.some((p) => chosen.includes(p) !== settings.pipelines.includes(p));

  // The card comes after the jobs are read, too late for the shell's own jump to a linked section
  useEffect(() => {
    const anchor = settingAnchorId('operations-jobs-actions');
    if (readFocusAnchor(window.location.search, window.location.hash) === anchor) focusSettingAnchor(anchor);
  }, []);

  const save = async () => {
    setState('saving');
    setError(null);
    try {
      const next = await jobsRequest<JobActionSettings>('PUT', 'actions', { body: { pipelines: chosen } });
      setChosen(next.pipelines);
      onSaved(next);
      setState('saved');
    } catch (e) {
      const { status, code } = e instanceof AdminClientError ? e : { status: 0, code: undefined };
      reportError(e, { shown: true, status });
      setError(t('jobsDash.action.error', { error: apiErrorMessage(code ?? 'unavailable', status || 503, locale) }));
      setState('idle');
    }
  };
  return (
    <HelpCard help="operations.jobs-actions" id={settingAnchorId('operations-jobs-actions')} className={`${panelClass} ${SETTING_SECTION_CLASS} space-y-3 p-4`} data-testid="jobs-action-settings">
      <h3 className="text-lg font-semibold">{t('jobsDash.settings.title')}</h3>
      <Link href="/features#jobsDashboardActions" className={linkClass}>
        {t('jobsDash.settings.features')}
      </Link>
      <RelatedSettings settingId="operations-jobs-actions" className="border-t border-border pt-3" />
      {settings.on ? (
        <>
          <p className="text-fg-muted">{t('jobsDash.settings.intro')}</p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {JOB_PIPELINES.map((p) => (
              <label key={p} data-setting={`jobs-action-settings.${p}`} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4 accent-accent"
                  checked={chosen.includes(p)}
                  onChange={(e) => {
                    setState('idle');
                    setChosen(e.target.checked ? [...chosen, p] : chosen.filter((x) => x !== p));
                  }}
                  data-testid={`jobs-actions-${p}`}
                />
                {pipelineText(t, p)}
              </label>
            ))}
          </div>
          <PageSave>
            {error && <p role="alert" className="text-danger-fg">{error}</p>}
            <p role="status" className="empty:hidden">{state === 'saved' && !changed ? t('jobsDash.settings.saved') : null}</p>
            <button type="button" className={primaryButtonClass} disabled={!changed || state === 'saving'} onClick={() => void save()} data-testid="jobs-actions-save">
              {state === 'saving' ? t('jobsDash.settings.saving') : t('jobsDash.settings.save')}
            </button>
          </PageSave>
        </>
      ) : (
        <p className="text-fg-muted">{t('jobsDash.settings.switchOff')}</p>
      )}
    </HelpCard>
  );
}
