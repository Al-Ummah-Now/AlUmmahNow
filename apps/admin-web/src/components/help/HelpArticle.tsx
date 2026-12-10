/**
 * One article of the admin guide (wiki AUN-ADMIN-HELP "An article, wiki style"; frames 03–08): the
 * breadcrumb, the title and its kind, when and in which wiki change it was updated, which synced copy is
 * showing and Edit on GitHub; the text; References, See also and What links here. The right column has the
 * contents and the page info, with who can act on what the page explains (AH-D5).
 */
import Link from '@/components/AppLink';
import { getI18n } from '@/i18n/server';
import { LocalTime } from '@/components/LocalTime';
import { Icon } from '@/components/shell/icons';
import { adminHelpCommitUrl, adminHelpEditUrl, adminHelpPrUrl } from '@al-ummah/shared-types';
import type { HelpPageView } from '@/lib/help/guide-model';
import type { HelpCopy } from '@/lib/help/guide';
import { ExternalMark, HelpContent, HelpKindChip, HelpLinkList, HelpReferences } from './HelpContent';
import { HelpBreadcrumbs } from './HelpBreadcrumbs';
import { HelpToc, type TocItem } from './HelpToc';
import { helpContentLabels, helpKindLabels } from './labels';

const SLOT = '\u0000';
const card = 'aun-card-pad bg-surface border border-border rounded-[var(--aun-radius-card)]';
const metaLink = 'text-link underline underline-offset-2 hover:text-link-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded';

export async function HelpArticle({ page, copy }: { page: HelpPageView; copy: HelpCopy }) {
  const { t, locale } = await getI18n();
  const kinds = helpKindLabels(t);
  const toc: TocItem[] = [
    ...page.headings.filter((h) => h.level === 2).map((h) => ({ id: h.id, label: h.text, level: 2 })),
    ...(page.references.length ? [{ id: 'references', label: t('adminHelp.references'), level: 2 }] : []),
    ...(page.seeAlso.length ? [{ id: 'see-also', label: t('adminHelp.seeAlso'), level: 2 }] : []),
    ...(page.backlinks.length ? [{ id: 'links-here', label: t('adminHelp.whatLinksHere'), level: 2 }] : []),
  ];
  const trail = [...(page.area ? [{ href: page.area.href, label: page.area.title }] : []), ...(page.parent ? [{ href: page.parent.href, label: page.parent.title }] : [])];
  // A sentence with a time inside it ("Synced {time} from"): the words around the slot, in the locale's order
  const around = (key: 'adminHelp.updated' | 'adminHelp.syncedFrom', slot: 'date' | 'time') => {
    const [before = '', after = ''] = t(key, { [slot]: SLOT }).split(SLOT);
    return [before.trim(), after.trim()] as const;
  };
  const [updatedBefore, updatedAfter] = around('adminHelp.updated', 'date');
  const [syncedBefore, syncedAfter] = around('adminHelp.syncedFrom', 'time');

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]" data-testid="help-article" data-help-id={page.id} data-kind={page.kind}>
      <article className={`${card} min-w-0`} aria-labelledby="help-article-title">
        <HelpBreadcrumbs trail={trail} current={page.short ?? page.title} />
        <div className="flex flex-wrap items-center gap-3">
          <h1 id="help-article-title" className="text-3xl font-bold text-fg">{page.title}</h1>
          <HelpKindChip kind={page.kind} label={kinds[page.kind]} />
        </div>
        <p className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-fg-muted" data-testid="help-meta">
          {page.updated.date && (
            <span className="inline-flex flex-wrap items-center gap-1" data-testid="help-updated">
              <Icon name="clock" className="size-4" />
              {updatedBefore}
              <LocalTime value={page.updated.date} />
              {updatedAfter}
              {page.updated.pr !== null && (
                <>
                  {' '}{t('adminHelp.updatedIn')}{' '}
                  <a href={adminHelpPrUrl(page.updated.pr)} target="_blank" rel="noopener noreferrer" className={metaLink}>
                    {t('adminHelp.wikiPr', { pr: page.updated.pr })}
                    <ExternalMark label={t('adminHelp.opensInNewTab')} />
                  </a>
                </>
              )}
            </span>
          )}
          <span className="inline-flex flex-wrap items-center gap-1" data-testid="help-synced">
            {syncedBefore}
            <LocalTime value={copy.syncedAt} withTime />
            {syncedAfter}
            <a href={adminHelpCommitUrl(copy.commit)} target="_blank" rel="noopener noreferrer" className={metaLink}>
              <code dir="ltr" className="font-mono">{copy.commit.slice(0, 7)}</code>
              <ExternalMark label={t('adminHelp.opensInNewTab')} />
            </a>
          </span>
          <a href={adminHelpEditUrl(page.path)} target="_blank" rel="noopener noreferrer" className={metaLink} data-testid="help-edit">
            {t('adminHelp.editOnGitHub')}
            <ExternalMark label={t('adminHelp.opensInNewTab')} />
          </a>
        </p>
        <div className="mt-4 lg:hidden">
          <HelpToc items={toc} title={t('adminHelp.onThisPage')} variant="fold" />
        </div>

        <div className="mt-5">
          <HelpContent blocks={page.body} locale={locale} labels={helpContentLabels(t)} />
        </div>
        <HelpReferences references={page.references} locale={locale} title={t('adminHelp.references')} note={t('adminHelp.referencesNote')} opensInNewTab={t('adminHelp.opensInNewTab')} />
        <HelpLinkList id="see-also" title={t('adminHelp.seeAlso')} links={page.seeAlso} kindLabels={kinds} />
        <HelpLinkList id="links-here" title={t('adminHelp.whatLinksHere')} links={page.backlinks} kindLabels={kinds} />
        <p className="mt-10 text-sm text-fg-muted" data-testid="help-not-legal-advice">{t('adminHelp.notLegalAdviceGuide')}</p>
      </article>

      <aside className="flex flex-col gap-6 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:self-start lg:overflow-y-auto" aria-label={t('adminHelp.pageInfo')}>
        <div className={`${card} max-lg:hidden`}>
          <HelpToc items={toc} title={t('adminHelp.onThisPage')} variant="rail" />
        </div>
        <section className={card} aria-labelledby="help-info-title" data-testid="help-page-info">
          <h2 id="help-info-title" className="text-xs font-semibold uppercase tracking-wider text-fg-muted rtl:text-sm rtl:normal-case rtl:tracking-normal">{t('adminHelp.pageInfo')}</h2>
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            {page.area && (
              <>
                <dt className="text-fg-muted">{t('adminHelp.infoArea')}</dt>
                <dd><Link href={page.area.href} className={metaLink}>{page.area.title}</Link></dd>
              </>
            )}
            {page.roles.length > 0 && (
              <>
                <dt className="text-fg-muted">{t('adminHelp.infoRoles')}</dt>
                <dd className="text-fg" data-testid="help-roles">{page.roles.join(locale === 'ar' ? '، ' : ', ')}</dd>
              </>
            )}
            <dt className="text-fg-muted">{t('adminHelp.infoId')}</dt>
            <dd><code data-help-exempt="literal metadata value named by its definition term" dir="ltr" className="break-all rounded bg-surface-2 px-1 font-mono text-xs text-fg">{page.id}</code></dd>
            <dt className="text-fg-muted">{t('adminHelp.infoFile')}</dt>
            <dd><code data-help-exempt="literal metadata value named by its definition term" dir="ltr" className="break-words rounded bg-surface-2 px-1 font-mono text-xs text-fg">
              {page.path.split('/').map((part, i) => (
                <span key={i}>{i > 0 && <>/<wbr /></>}{part}</span>
              ))}
            </code></dd>
          </dl>
          {page.route && (
            <div className="aun-actions mt-4">
              <Link href={page.route} className="aun-btn aun-btn-tonal" data-testid="help-open-page">
                {t('adminHelp.openThePage')}
              </Link>
            </div>
          )}
        </section>
      </aside>
    </div>
  );
}
