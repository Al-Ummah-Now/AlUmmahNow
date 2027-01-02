import type { Locale } from '@/i18n/config';
import type { AdReport, ReportTable } from '@/lib/ads/results';

/** More days than this go beside each other, so a month stays on one page */
const ONE_COLUMN = 16;

function Table({ table, rows = table.rows, hidden = false }: { table: ReportTable; rows?: string[][]; hidden?: boolean }) {
  return (
    <div className="relative self-start">
      <table className="w-full text-sm print:text-xs">
        <caption className={hidden ? 'sr-only' : 'pb-1 text-start font-semibold text-fg'}>{table.title}</caption>
        <thead>
          <tr className="border-b border-border text-fg-muted">
            {table.head.map((h, i) => <th key={h} scope="col" className={`py-1 font-medium ${i === 1 || i === 2 ? 'text-end' : 'text-start'} ${i === 3 ? 'ps-3' : ''}`}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]} className="border-b border-border last:border-0">
              {row.map((text, i) => (i ? <td key={table.head[i]} className={`py-0.5 tabular-nums text-fg ${i === 3 ? 'ps-3' : 'text-end'}`}>{text}</td> : <th key="name" scope="row" className={`py-0.5 text-start font-normal text-fg ${hidden ? 'whitespace-nowrap' : ''}`}>{text}</th>))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The report a sponsor gets, as one sheet in its own language. Printing the page prints this alone (globals.css, `print-sheet`). */
export function ReportSheet({ report, locale, from }: { report: AdReport; locale: Locale; from: string }) {
  const [days, ...splits] = report.tables;
  const half = days!.rows.length > ONE_COLUMN ? Math.ceil(days!.rows.length / 2) : days!.rows.length;
  return (
    <div lang={locale} dir={locale === 'ar' ? 'rtl' : 'ltr'} data-testid="ad-report">
      <p className="text-sm text-fg-muted">{from}</p>
      <h2 className="text-2xl font-bold text-fg">{report.title}</h2>
      <p className="own-dir mb-3 break-words text-lg text-fg" dir="auto">{report.headline}</p>
      <dl className="mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm print:text-xs sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] print:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
        {report.facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="text-fg"><bdi>{value}</bdi></dd>
          </div>
        ))}
      </dl>
      {days!.rows.length > 0 && (
        <>
          <div className="mb-4 grid gap-x-8 gap-y-4 sm:grid-cols-3 print:grid-cols-3">{splits.map((table) => <Table key={table.key} table={table} />)}</div>
          <p className="pb-1 text-sm font-semibold text-fg" aria-hidden="true">{days!.title}</p>
          <div className={`mb-4 grid gap-x-8 ${half < days!.rows.length ? 'sm:grid-cols-2 print:grid-cols-2' : ''}`}>
            <Table table={days!} rows={days!.rows.slice(0, half)} hidden />
            {half < days!.rows.length && <Table table={days!} rows={days!.rows.slice(half)} hidden />}
          </div>
        </>
      )}
      <ul className="list-disc space-y-0.5 ps-5 text-xs text-fg-muted">{report.notes.map((note) => <li key={note}>{note}</li>)}</ul>
    </div>
  );
}
