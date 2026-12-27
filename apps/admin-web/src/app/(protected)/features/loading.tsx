import { FEATURE_GROUPS, FEATURE_GROUP_TEXT, FEATURE_REGISTRY } from '@al-ummah/shared-types';
import { getI18n } from '@/i18n/server';

/** The Features page while its list loads: the real header and groups, and one placeholder row per feature. */
export default async function FeaturesLoading() {
  const { t, locale } = await getI18n();
  return (
    <div aria-busy="true" data-testid="features-loading">
      <div className="mb-6">
        <h1 className="text-3xl font-bold text-fg">{t('features.title')}</h1>
        <p className="mt-2 max-w-prose text-fg-muted">{t('features.intro')}</p>
        <p className="sr-only" role="status">
          {t('features.loading')}
        </p>
      </div>
      <div aria-hidden="true">
        <div className="mb-6 h-11 max-w-xl animate-pulse rounded-lg border border-border bg-surface motion-reduce:animate-none" />
        <div className="mb-6 flex flex-wrap gap-2">
          {['w-20', 'w-20', 'w-20', 'w-40'].map((width, i) => (
            <div key={i} className={`h-11 animate-pulse rounded-full border border-border bg-surface motion-reduce:animate-none md:h-9 ${width}`} />
          ))}
        </div>
        <ul className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURE_GROUPS.map((group) => (
            <li key={group} className="flex items-start gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 shadow-sm" data-solid-surface>
              <div className="mt-0.5 size-9 shrink-0 rounded-lg bg-surface-2" />
              <div className="flex-1">
                <p className="font-semibold text-fg">{FEATURE_GROUP_TEXT[group].name[locale]}</p>
                <p className="mt-0.5 text-sm text-fg-muted [text-wrap:pretty]">{FEATURE_GROUP_TEXT[group].covers[locale]}</p>
                <div className="mt-3 h-3.5 w-20 animate-pulse rounded bg-fg/10 motion-reduce:animate-none" />
              </div>
            </li>
          ))}
        </ul>
        <div className="space-y-5">
          {FEATURE_GROUPS.map((group) => (
            <div key={group} className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm" data-solid-surface>
              <div className="border-b border-border bg-surface-2 px-4 py-3 text-lg font-semibold text-fg sm:px-5">{FEATURE_GROUP_TEXT[group].name[locale]}</div>
              <ul className="divide-y divide-border">
                {FEATURE_REGISTRY.filter((d) => d.group === group).map((d) => (
                  <li key={d.key} className="flex items-center justify-between gap-4 px-4 py-4 sm:px-5">
                    <div className="flex-1 space-y-2">
                      <div className="h-4 w-44 max-w-full animate-pulse rounded bg-fg/10 motion-reduce:animate-none" />
                      <div className="h-3.5 w-72 max-w-full animate-pulse rounded bg-fg/10 motion-reduce:animate-none" />
                    </div>
                    <div className="h-6 w-24 shrink-0 animate-pulse rounded-full bg-fg/10 motion-reduce:animate-none" />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
