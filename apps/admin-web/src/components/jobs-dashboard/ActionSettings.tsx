'use client';

/** Super admins: which pipelines have Retry and Cancel. One pipeline at a time is how they are rolled out (docs/admin/JOBS-DASHBOARD.md, Actions). */
import { useState } from 'react';
import { JOB_PIPELINES, type JobActionSettings } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { HelpCard } from '@/components/help/HelpCard';
import { smallButtonClass } from '@/components/content/parts';
import { linkClass } from '@/components/ui';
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
    <HelpCard help="operations.jobs-actions" className={`${panelClass} space-y-3 p-4`} data-testid="jobs-action-settings">
      <h3 className="text-lg font-semibold">{t('jobsDash.settings.title')}</h3>
      {settings.on ? (
        <>
          <p className="text-fg-muted">{t('jobsDash.settings.intro')}</p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {JOB_PIPELINES.map((p) => (
              <label key={p} className="flex items-center gap-2">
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
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={smallButtonClass} disabled={!changed || state === 'saving'} onClick={() => void save()} data-testid="jobs-actions-save">
              {state === 'saving' ? t('jobsDash.settings.saving') : t('jobsDash.settings.save')}
            </button>
            <span role="status">{state === 'saved' && !changed && t('jobsDash.settings.saved')}</span>
            {error && <span role="alert" className="text-danger-fg">{error}</span>}
          </div>
        </>
      ) : (
        <p className="text-fg-muted">{t('jobsDash.settings.switchOff')}</p>
      )}
      <Link href="/features" className={linkClass}>
        {t('jobsDash.settings.features')}
      </Link>
    </HelpCard>
  );
}
