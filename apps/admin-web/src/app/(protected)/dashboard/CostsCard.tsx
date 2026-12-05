import Link from '@/components/AppLink';
import { cardClass, linkClass } from '@/components/ui';
import { allowanceUse, usage } from '../costs/details';
import { loadCosts } from '../costs/frame';
import type { CostsDashboard } from '@/lib/api/costs-types';
import type { Translator } from '@/i18n/translate';
import type { OpsFormats } from '../operations/model';
import { topCostLines } from '../costs/model';

export async function CostsCard() {
  const { d, f, t, noAccess } = await loadCosts();
  if (noAccess) return null;
  if (!d) return <Link href="/costs" className={linkClass}>{t('costs.title')}</Link>;
  return <CostsSummary d={d} f={f} t={t} />;
}

export function CostsSummary({ d, f, t }: { d: Pick<CostsDashboard, 'budget' | 'products' | 'cloudflare'>; f: OpsFormats; t: Translator }) {
  const { budget } = d;
  const allowances = d.cloudflare.lines.flatMap((line) => {
    const use = allowanceUse(line);
    return use && use.share >= 0.7 && line.billed ? [{ line, share: use.share }] : [];
  }).sort((a, b) => b.share - a.share).slice(0, 3);

  return (
    <section aria-labelledby="dashboard-costs-heading" className={`${cardClass} mt-6 space-y-5`}>
      <h2 id="dashboard-costs-heading" className="text-xl font-semibold text-fg">
        <Link href="/costs" className={linkClass}>{t('costs.title')}</Link>
      </h2>
      <dl className="grid gap-3 sm:grid-cols-3">
        {[
          [t('costs.budget.spent'), f.usd(budget.mtd)],
          [t('costs.budget.monthlyBudget'), budget.capUsd === null ? t('costs.budget.notSet') : f.usd(budget.capUsd)],
          [t('costs.budget.forecast'), f.usd(budget.projected)],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-fg-muted">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums"><bdi>{value}</bdi></dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-5 border-t border-border pt-4 sm:grid-cols-2">
        <div>
          <h3 className="mb-2 text-sm font-semibold text-fg">{t('dashboard.topCosts')}</h3>
          <ul className="space-y-1">
            {topCostLines(d.products).map((line) => (
              <li key={line.product}>
                <Link href="/costs" className={`${linkClass} flex justify-between gap-2`}>
                  <bdi>{t(`costs.products.${line.product}`)}</bdi><bdi>{f.usd(line.mtd)}</bdi>
                </Link>
              </li>
            ))}
          </ul>
        </div>
        {allowances.length > 0 && (
          <div>
            <h3 className="mb-2 text-sm font-semibold text-fg">{t('dashboard.allowancesNearLimit')}</h3>
            <ul className="space-y-1">
              {allowances.map(({ line, share }) => (
                <li key={line.key}>
                  <Link href="/costs/cloudflare" className={`${linkClass} flex flex-wrap justify-between gap-x-2`}>
                    <span>{t(`costs.cloudflare.meters.${line.key}`)}</span>
                    <span><bdi>{usage(line, line.account ?? line.used, t, f)} / {usage(line, line.included, t, f)}</bdi>
                      {t('common.sep')}<bdi>{f.percent(share)}</bdi></span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
