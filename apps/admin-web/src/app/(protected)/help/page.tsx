import { helpItemSearch } from '@/lib/help/items';
import Link from '@/components/AppLink';
import { BackToPage } from '@/components/BackToPage';
import { getI18n } from '@/i18n/server';
import { HelpSearch } from '@/components/help/HelpSearch';
import { matchHelp, type HelpSearchItem } from '@/lib/help/search';
import { BuiltInHelpHome } from '@/components/help/BuiltInHelp';
import { LocalTime } from '@/components/LocalTime';
import { Icon, isIconName, type IconName } from '@/components/shell/icons';
import { loadGuide, loadHelpCheck } from '@/lib/help/guide';
import { areaViews, countKind, type HelpGuide } from '@/lib/help/guide-model';
import { adminHelpHref } from '@al-ummah/shared-types';

const card = 'aun-card-pad bg-surface border border-border rounded-[var(--aun-radius-card)]';
const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
/** The whole card is the link: the title's link covers it */
const coverLink = `after:absolute after:inset-0 after:rounded-[var(--aun-radius-card)] after:content-[''] ${focusRing} focus-visible:after:ring-2 focus-visible:after:ring-focus`;

function guideItems(guide: HelpGuide): HelpSearchItem[] {
  const areaTitle = new Map(guide.areas.map((a) => [a.id, a.title]));
  return guide.pages.map((p) => ({ href: adminHelpHref(p), label: p.title, area: areaTitle.get(p.area) ?? '', summary: p.summary }));
}

/**
 * The admin guide (wiki AUN-ADMIN-HELP "Help home"): written in the wiki and synced into this admin. Quick
 * links, anything that needs attention, the areas as in the admin menu and the Help status. Every admin
 * role reads all of it (AH-D5). ?q= lists the matching articles (Enter in the search box).
 */
export default async function AdminHelpPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { t, locale } = await getI18n();
  const raw = (await searchParams).q;
  const q = (Array.isArray(raw) ? raw[0] : raw)?.trim().slice(0, 200) ?? '';
  const [loaded, check] = await Promise.all([loadGuide(locale), loadHelpCheck()]);
  if (loaded.state !== 'ready') return <BuiltInHelpHome q={q} state={loaded.state} />;
  const { guide, copy } = loaded;

  const items = [...guideItems(guide), ...helpItemSearch(t)];
  const matches = q ? matchHelp(items, q) : [];
  const areas = areaViews(guide);
  const shortcuts = guide.byId.get('guide.shortcuts');
  const syncRunbook = guide.byId.get('job.help.sync');
  const whatsNew = countKind(guide, 'whats-new');
  const quick: { href: string; icon: IconName; title: string; note: string; id: string }[] = [
    { id: 'whats-new', href: '/help/whats-new', icon: 'spark', title: t('adminHelp.quick.whatsNew'), note: whatsNew ? t('adminHelp.quick.whatsNewCount', { count: whatsNew }) : t('adminHelp.quick.whatsNewNone') },
    { id: 'glossary', href: '/help/glossary', icon: 'list', title: t('adminHelp.quick.glossary'), note: t('adminHelp.quick.glossaryCount', { count: countKind(guide, 'glossary') }) },
    { id: 'runbooks', href: '/help/runbooks', icon: 'activity', title: t('adminHelp.quick.troubleshooting'), note: t('adminHelp.quick.troubleshootingCount', { count: countKind(guide, 'runbook') }) },
    { id: 'tasks', href: '/help/tasks', icon: 'check', title: t('adminHelp.quick.tasks'), note: t('adminHelp.quick.tasksCount', { count: countKind(guide, 'task') }) },
    ...(shortcuts ? [{ id: 'shortcuts', href: adminHelpHref(shortcuts), icon: 'help' as const, title: t('adminHelp.quick.shortcuts'), note: t('adminHelp.quick.shortcutsNote') }] : []),
  ];
  // One failed check is usually GitHub being slow; two in a row is worth a look
  const failing = check && check.result === 'error' && check.failures >= 2 ? check.failures : 0;

  return (
    <div className="max-w-6xl" data-testid="admin-help" data-commit={copy.commit}>
      <BackToPage area="/help">{t('adminHelp.back')}</BackToPage>
      <div className="mb-6 max-w-4xl">
        <h1 className="text-3xl font-bold text-fg">{t('adminHelp.title')}</h1>
        <p className="text-fg-muted mt-1">{t('adminHelp.guideSubtitle')}</p>
      </div>
      <HelpSearch items={items} defaultValue={q} guide />

      {q && (
        <section data-help-exempt="the guide's own search results" className={`${card} mt-6`} aria-labelledby="help-results-title" data-testid="help-results">
          <h2 id="help-results-title" className="text-lg font-semibold text-fg">
            {matches.length ? t('adminHelp.articleMatches', { count: matches.length }) : t('adminHelp.noArticleMatches', { query: q })}
          </h2>
          <ul className="mt-3 space-y-3">
            {matches.slice(0, 50).map((m) => (
              <li key={m.href}>
                <Link href={m.href} className={`font-medium text-link underline-offset-2 hover:underline rounded ${focusRing}`}>
                  {m.label}
                </Link>
                {m.area && <span className="text-sm text-fg-muted">{t('common.sep')}{m.area}</span>}
                <p className="text-sm text-fg-muted">{m.summary}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      <nav aria-label={t('adminHelp.quick.label')} className="mt-6">
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5" data-testid="help-quick">
          {quick.map((c) => (
            <li key={c.id} className={`${card} relative`} data-quick={c.id}>
              <Link href={c.href} className={`flex items-center gap-2 font-semibold text-fg ${coverLink}`}>
                <Icon name={c.icon} className="size-5 text-fg-muted" />
                {c.title}
              </Link>
              <p className="mt-1 text-sm text-fg-muted">{c.note}</p>
            </li>
          ))}
        </ul>
      </nav>

      {failing > 0 && (
        <div role="status" className={`${card} mt-4 flex flex-wrap items-center justify-between gap-3 border-s-4 border-s-[color:var(--color-warning-fg)]`} data-testid="help-attention">
          <p className="flex items-center gap-2 text-fg">
            <Icon name="alert" className="size-5 text-warning-fg" />
            <span>
              <strong className="font-semibold">{t('adminHelp.needsAttention')}</strong> {t('adminHelp.syncFailing', { count: failing })}
            </span>
          </p>
          {syncRunbook && (
            <Link href={adminHelpHref(syncRunbook)} className="aun-btn aun-btn-tonal">
              {t('adminHelp.openRunbook')}
            </Link>
          )}
        </div>
      )}

      <h2 className="mt-8 text-xl font-semibold text-fg">{t('adminHelp.areasTitle')}</h2>
      <ul className="mt-3 grid gap-4 md:grid-cols-2 xl:grid-cols-4" data-testid="help-areas">
        {areas.map((a) => (
          <li key={a.id} className={`${card} relative flex flex-col`} data-testid="help-area-card" data-area={a.id}>
            <div className="flex items-start justify-between gap-3">
              <Link href={a.href} className={`flex items-center gap-2 text-lg font-semibold text-fg ${coverLink}`}>
                <Icon name={isIconName(a.icon) ? a.icon : 'file'} className="size-5 text-fg-muted" />
                {a.title}
              </Link>
              <span data-help-exempt="the count includes its article label" className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs font-semibold text-fg-muted">{t('adminHelp.articles', { count: a.pages.filter((p) => p.kind !== 'glossary').length })}</span>
            </div>
            <p className="mt-2 text-sm text-fg">{a.summary}</p>
          </li>
        ))}
        <li className={`${card} relative flex flex-col`} data-testid="help-status-card">
          {syncRunbook ? (
            <Link href={adminHelpHref(syncRunbook)} className={`flex items-center gap-2 text-lg font-semibold text-fg ${coverLink}`}>
              <Icon name="clock" className="size-5 text-fg-muted" />
              {t('adminHelp.status.title')}
            </Link>
          ) : (
            <h3 className="flex items-center gap-2 text-lg font-semibold text-fg">
              <Icon name="clock" className="size-5 text-fg-muted" />
              {t('adminHelp.status.title')}
            </h3>
          )}
          <p className="mt-2 text-sm text-fg">{t('adminHelp.status.synced', { time: '' })}<LocalTime value={copy.syncedAt} withTime /></p>
          <p className="mt-1 text-sm text-fg-muted">
            {t('adminHelp.status.commit', { commit: '' })}
            <code data-help-exempt="the preceding label identifies the source commit" dir="ltr" className="rounded bg-surface-2 px-1 font-mono text-xs text-fg">{copy.commit.slice(0, 7)}</code>
            {t('common.sep')}
            {t('adminHelp.status.pages', { count: copy.pages })}
          </p>
        </li>
      </ul>
      <p className="mt-8 text-sm text-fg-muted" data-testid="help-not-legal-advice">
        {t('adminHelp.notLegalAdviceGuide')}
      </p>
    </div>
  );
}
