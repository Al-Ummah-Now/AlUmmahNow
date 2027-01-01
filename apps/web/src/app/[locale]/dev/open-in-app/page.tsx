/**
 * "Open in app" (wiki AUN-APP-UPDATES §14.2) to try on a real phone before it is on the live site: the site's own bar, one
 * for each kind of page, for links of the live site that the tester pastes. Not on production or stage: 404, decided per
 * request (./links.ts). Linked from nowhere and in no sitemap. The links are this page's address, so it can be sent to another app.
 */
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { localizeDigits } from '@al-ummah/shared-types';
import { storeListings } from '@al-ummah/tenancy';
import { OpenInAppBar } from '@/components/open-in-app/OpenInAppBar';
import { OpenInAppProvider } from '@/components/open-in-app/OpenInAppProvider';
import { Input } from '@/components/ui/input';
import { pageBrand } from '@/lib/brand';
import { getTranslations } from '@/lib/i18n';
import { openInAppFor } from '@/lib/open-in-app/eligible';
import { COPY } from './copy';
import { EXAMPLE, KINDS, linkTarget, testPageAllowed } from './links';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Open in app test', robots: { index: false, follow: false } };

interface Props {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function OpenInAppTestPage({ params, searchParams }: Props) {
  const request = await headers();
  if (!testPageAllowed(process.env.NEXTJS_ENV, request.get('host'))) notFound();
  const lang = (await params).locale === 'ar' ? 'ar' : 'en';
  const query = await searchParams;
  const value = (name: string) => [query[name]].flat()[0] ?? '';
  const brand = pageBrand();
  const host = brand.domains.production.web ?? '';
  // As production decides it; a bar closed here is back on a reload
  const app = openInAppFor(request.get('user-agent'), undefined, storeListings(brand, 'production'));
  const copy = COPY[lang];
  const bar = getTranslations(lang).openInApp;
  const words: Record<string, string> = { host: `\u2068${host}\u2069`, show: copy.show, open: bar.open, missed: bar.missed, store: bar.store };
  const text = (line: string) => line.replace(/\{(\w+)\}/g, (_, name: string) => words[name]);
  const parts = [[copy.steps, copy.prepare], [copy.withApp, copy.withAppSteps], [copy.withoutApp, copy.withoutAppSteps], [copy.again, copy.againSteps]] as const;
  const first = parts.map((_, i) => parts.slice(0, i).reduce((n, [, steps]) => n + steps.length, 1));

  return (
    <main className="mx-auto w-full max-w-lg px-4 py-6 text-foreground">
      <h1 className="text-2xl font-bold">{copy.title}</h1>
      <p className="mt-2 text-muted-foreground">{text(copy.lead)}</p>
      {parts.map(([heading, steps], i) => (
        <section key={heading} className="mt-5">
          <h2 className="font-semibold">{heading}</h2>
          <ol className="mt-2 space-y-2">
            {steps.map((step, n) => <li key={step} className="flex gap-2"><span className="flex-none font-semibold">{localizeDigits(lang, `${first[i] + n}.`)}</span><span className="min-w-0">{text(step)}</span></li>)}
          </ol>
        </section>
      ))}
      {!app && <p role="note" className="mt-6 font-semibold" data-testid="not-a-phone">{copy.notPhone}</p>}
      <form action={`/${lang}/dev/open-in-app`} className="mt-6 space-y-6">
        {KINDS.map((kind) => {
          const link = value(kind);
          const target = linkTarget(kind, link, host);
          return (
            <div key={kind} className="space-y-2" data-testid={`row-${kind}`}>
              <label htmlFor={kind} className="block font-semibold">{copy.kinds[kind]}</label>
              <Input id={kind} name={kind} type="url" dir="ltr" autoComplete="off" defaultValue={link} placeholder={`https://${host}${EXAMPLE[kind]}`} aria-describedby={target ? undefined : `${kind}-why`} aria-invalid={!!link && !target} className="min-h-11 text-base" />
              {kind === 'video' && (
                <label className="flex items-center justify-between gap-3">{copy.start}<Input name="t" dir="ltr" inputMode="numeric" autoComplete="off" defaultValue={value('t')} className="min-h-11 w-24 text-base" /></label>
              )}
              {/* `list`: the plain row. A Short's own place is between its player and the tab bar, which this page has not */}
              {target
                ? <OpenInAppProvider app={app}><OpenInAppBar target={target} place="list" /></OpenInAppProvider>
                : <p id={`${kind}-why`} className="text-sm text-muted-foreground">{text(link ? copy.wrong : copy.empty)}</p>}
            </div>
          );
        })}
        <button type="submit" className="b b-primary min-h-11 w-full">{copy.show}</button>
      </form>
    </main>
  );
}
