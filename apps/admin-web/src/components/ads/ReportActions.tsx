'use client';

import { primarySmallButtonClass, smallButtonClass } from '@/components/content/parts';
import { useLanguage } from '@/i18n/I18nProvider';

/** Saves the report: as a page (the browser's print window also saves a PDF) or as a file for a spreadsheet. */
export function ReportActions({ csv, fileName }: { csv: string; fileName: string }) {
  const { t } = useLanguage();
  const download = () => {
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: fileName });
    link.click();
    // Safari reads the address after the click
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primarySmallButtonClass} onClick={() => window.print()} data-testid="ad-report-print">{t('ads.report.print')}</button>
      <button type="button" className={smallButtonClass} onClick={download} data-testid="ad-report-csv">{t('ads.report.file')}</button>
    </div>
  );
}
