import type { CsamCaseSummary } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { getCsamCases, getCsamSettingsLogSafe, getCsamSettingsSafe } from './load';
import { AccessLog } from './AccessLog';
import { getAdminSession } from '@/lib/auth';
import { isSuperAdmin } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { type MessageKey, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { CSAM_STATUS_TONE, CSAM_TONE_CLASS, needsReport, prefillOf, retentionLabelKey, sortCases } from './model';
import { IntakeForm, SettingsCard } from './CsamAdmin';

import { LocalTime } from '@/components/LocalTime';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { CellTime, CellValue } from '@/components/list/Cell';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
export const dynamic = 'force-dynamic';

/**
 * CSAM cases (docs/specs/CSAM-RESPONSE.md): paste a Cloudflare CSAM alert to open cases (mapped
 * URLs are taken down at once and the uploader frozen), the open cases with what each still needs,
 * and the owner's settings (retention, Cloudflare webhook). Super admins only; every read is
 * logged by admin-api.
 */
export default async function CsamCasesPage({ searchParams }: { searchParams: Promise<{ prefill?: string | string[]; offset?: string | string[]; pageSize?: string | string[] }> }) {
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  if (!isSuperAdmin(session?.user.role)) return <ErrorAlert testId="csam-no-access">{t('csamPage.noAccess')}</ErrorAlert>;

  const raw = await searchParams;
  const pageSize = await tablePageSize('csam', raw);
  const offset = Math.max(0, Number.parseInt(String(raw.offset ?? ''), 10) || 0);
  const [page, settings, settingsLog] = await Promise.all([getCsamCases({ limit: pageSize, offset }), getCsamSettingsSafe(), getCsamSettingsLogSafe()]);
  const cases = page?.items ?? null;

  return (
    <div>
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('csamPage.title')}</h1>
        <p className="text-fg-muted mt-1">{t('csamPage.subtitle')}</p>
      </div>

      <IntakeForm initialText={prefillOf(raw.prefill)} />

      <HelpCard help="moderation.csam-cases" className={`${cardClass} mb-6`} aria-labelledby="csam-cases-title" data-testid="csam-cases">
        <h2 id="csam-cases-title" className="text-lg font-semibold text-fg mb-3">
          {t('csamPage.list.title')}
        </h2>
        {cases === null ? (
          <ErrorAlert testId="csam-load-error">{t('csamPage.loadFailed')}</ErrorAlert>
        ) : cases.length === 0 ? (
          <p className="text-fg-muted" data-testid="csam-empty">
            {t('csamPage.list.empty')}
          </p>
        ) : (
          <CaseTable cases={cases} locale={locale} t={t} />
        )}
        {page && <TablePager table="csam" position={{ kind: 'offset', offset, total: null, more: page.more }} pageSize={pageSize} shown={page.items.length} testId="csam-pager" />}
      </HelpCard>

      {settings === null ? <ErrorAlert testId="csam-settings-error">{t('csamPage.settings.loadFailed')}</ErrorAlert> : <SettingsCard settings={settings} />}

      <HelpCard help="moderation.csam-settings-log" className={`${cardClass} mt-6`} aria-labelledby="csam-settings-log-title" data-testid="csam-settings-log">
        <h2 id="csam-settings-log-title" className="text-lg font-semibold text-fg mb-3">
          {t('csamPage.settings.logTitle')}
        </h2>
        {settingsLog === null ? <ErrorAlert>{t('csamPage.log.loadFailed')}</ErrorAlert> : <AccessLog entries={settingsLog} t={t} locale={locale} />}
      </HelpCard>
    </div>
  );
}

function CaseTable({ cases, t }: { cases: CsamCaseSummary[]; locale: Locale; t: Translator }) {
  const sorted = sortCases(cases);
  const retention = (c: CsamCaseSummary) =>
    ({
      deleted: t('csamPage.list.evidenceDeleted'),
      hold: t('csamPage.list.retainHold'),
      date: c.retainUntil ? <LocalTime value={c.retainUntil} /> : '',
      untilReported: t('csamPage.list.retainUntilReported'),
    })[retentionLabelKey(c)];
  const status = (c: CsamCaseSummary) => (
    <Tip help="moderation.csam-status" className={`inline-block whitespace-nowrap rounded border px-2 py-0.5 text-xs font-medium ${CSAM_TONE_CLASS[CSAM_STATUS_TONE[c.status]]}`}>{t(`csamPage.statuses.${c.status}` as MessageKey)}</Tip>
  );
  return (
    <>
      {/* Phones: one card per case (a five-column table leaves the URL a few letters wide) */}
      <ul className="sm:hidden divide-y divide-border" data-testid="csam-case-cards">
        {sorted.map((c) => (
          <li key={c.id} className="py-3 space-y-2" data-testid="csam-case-card" data-status={c.status}>
            <div className="flex flex-wrap items-center gap-2">
              {status(c)}
              {c.legalHold && <Tip help="moderation.csam-hold" className="text-xs text-fg-muted">{t('csamPage.list.hold')}</Tip>}
            </div>
            <Link className={`${linkClass} block break-all text-sm`} href={`/moderation/csam/${encodeURIComponent(c.id)}`}>
            <bdi dir="ltr">{c.matchedUrl}</bdi>
          </Link>
            {needsReport(c.status) && <p className="text-xs text-danger-fg">{t('csamPage.list.needsReport')}</p>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <dt className="text-fg-muted">{t('csamPage.list.colKind')}</dt>
              <dd className="text-fg">{c.itemKind ? t(`csamPage.kinds.${c.itemKind}` as MessageKey) : '—'}</dd>
              <dt className="text-fg-muted">{t('csamPage.list.colDetected')}</dt>
              <dd className="text-fg"><LocalTime value={c.detectedAt} withTime /></dd>
              <dt className="text-fg-muted">{t('csamPage.list.colRetain')}</dt>
              <dd className="text-fg">{retention(c)}</dd>
            </dl>
          </li>
        ))}
      </ul>
      <div className="relative hidden sm:block overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">{t('csamPage.list.title')}</caption>
          <thead>
            <tr className="text-fg-muted">
              <th scope="col" className="p-2 text-start font-medium">
                {t('csamPage.list.colUrl')}
              </th>
              <th scope="col" className="p-2 text-start font-medium">
                {t('csamPage.list.colStatus')}
              </th>
              <th scope="col" className="p-2 text-start font-medium">
                {t('csamPage.list.colKind')}
              </th>
              <th scope="col" className="p-2 text-start font-medium">
                {t('csamPage.list.colDetected')}
              </th>
              <th scope="col" className="p-2 text-start font-medium">
                {t('csamPage.list.colRetain')}
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((c) => (
              <tr key={c.id} className="border-t border-border align-top" data-testid="csam-case-row" data-status={c.status}>
                <th scope="row" className="p-2 text-start font-normal max-w-md">
                  <Link className={`${linkClass} break-all`} href={`/moderation/csam/${encodeURIComponent(c.id)}`} dir="ltr" data-testid="csam-case-link">
                    {c.matchedUrl}
                  </Link>
                  {needsReport(c.status) && (
                    <span className="block text-xs text-danger-fg mt-1" data-testid="csam-needs-report">
                      {t('csamPage.list.needsReport')}
                    </span>
                  )}
                </th>
                <td className="p-2">
                  {status(c)}
                  {c.legalHold && <Tip help="moderation.csam-hold" as="div" className="text-xs text-fg-muted mt-1">{t('csamPage.list.hold')}</Tip>}
                </td>
                <td className="p-2 text-fg-muted"><CellValue value={c.itemKind ? t(`csamPage.kinds.${c.itemKind}` as MessageKey) : '—'} /></td>
                <td className="p-2 whitespace-nowrap text-fg-muted"><CellTime value={c.detectedAt} /></td>
                <td className="p-2 whitespace-nowrap text-fg-muted">{retention(c)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
