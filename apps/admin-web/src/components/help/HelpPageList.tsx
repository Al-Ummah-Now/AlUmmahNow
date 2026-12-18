/**
 * A list of guide articles (wiki AUN-ADMIN-HELP): an area as in the menu, the glossary, the runbooks, the
 * task guides or What's new. Each article with its kind and its one-line summary.
 */
import Link from '@/components/AppLink';
import { getI18n } from '@/i18n/server';
import type { AdminHelpKind } from '@al-ummah/shared-types';
import type { HelpPageLink } from '@/lib/help/guide-model';
import { Icon } from '@/components/shell/icons';
import { HelpBreadcrumbs } from './HelpBreadcrumbs';
import { helpKindIcon } from './HelpContent';
import { helpKindGroupLabels, helpKindLabels } from './labels';

const card = 'aun-card-pad bg-surface border border-border rounded-[var(--aun-radius-card)]';
const ORDER: AdminHelpKind[] = ['page', 'task', 'runbook', 'glossary', 'guide', 'whats-new'];

export async function HelpPageList({ title, intro, pages, empty, testId, groupByKind = false }: { title: string; intro: string; pages: HelpPageLink[]; empty: string; testId: string; groupByKind?: boolean }) {
  const { t } = await getI18n();
  const kinds = helpKindLabels(t);
  const groupTitles = helpKindGroupLabels(t);
  const mixed = new Set(pages.map((p) => p.kind)).size > 1;
  const groups = groupByKind ? ORDER.map((kind) => ({ kind, pages: pages.filter((p) => p.kind === kind) })).filter((g) => g.pages.length) : [{ kind: null, pages }];
  return (
    <div className="max-w-5xl" data-testid={testId}>
      <HelpBreadcrumbs trail={[]} current={title} />
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{title}</h1>
        <p className="mt-1 text-fg-muted">{intro}</p>
      </div>
      {pages.length === 0 && <p className={`${card} text-fg-muted`}>{empty}</p>}
      {groups.map((g) => (
        <section key={g.kind ?? 'all'} aria-labelledby={g.kind ? `help-kind-${g.kind}` : undefined} className="mt-6 first:mt-0">
          {g.kind && (
            <h2 id={`help-kind-${g.kind}`} className="mb-3 flex items-center gap-2 text-lg font-semibold text-fg">
              <Icon name={helpKindIcon[g.kind]} className="size-5 text-fg-muted" />
              {groupTitles[g.kind]}
            </h2>
          )}
          <ul className={`${card} divide-y divide-border !py-1`}>
            {g.pages.map((p) => (
              <li key={p.id} className="py-3" data-testid="help-list-item" data-help-id={p.id}>
                <Link href={p.href} className="font-medium text-link underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
                  {p.title}
                </Link>
                {!g.kind && mixed && <span className="text-sm text-fg-muted"> · {kinds[p.kind]}</span>}
                <p className="mt-0.5 text-sm text-fg-muted">{p.summary}</p>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
