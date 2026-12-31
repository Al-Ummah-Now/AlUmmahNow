/**
 * The public Apps download page on the videos site (`/{locale}/apps`).
 * The files follow the `appDownloads` feature switch, the store pages the brand's registry (lib/apps/stores.ts).
 * With neither there is no page: 404 (product-rules "Hidden when off").
 */
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { detectDownloadOs } from '@al-ummah/shared-types';
import { AppsDownloadPage } from '@/components/apps/AppsDownloadPage';
import { JsonLd } from '@/components/seo/JsonLd';
import { APPS_COPY, type AppLocale } from '@/lib/apps/copy';
import { pageStoreListings, storeAppsLd } from '@/lib/apps/stores';
import { fetchPublicDownloads } from '@/lib/apps/downloads';
import { getFeatures } from '@/lib/features/server';

export const dynamic = 'force-dynamic';

type Params = Promise<{ locale: string }>;

const langOf = (locale: string): AppLocale => (locale === 'ar' ? 'ar' : 'en');

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { locale } = await params;
  const l = langOf(locale);
  const copy = APPS_COPY[l];
  const features = await getFeatures();
  if (!features.appDownloads && pageStoreListings().length === 0) return {};
  return {
    title: copy.title,
    description: features.appDownloads ? copy.lead : copy.leadMobile,
    alternates: { canonical: `/${l}/apps`, languages: { en: '/en/apps', ar: '/ar/apps' } },
  };
}

export default async function AppsPage({ params }: { params: Params }) {
  const { locale } = await params;
  const features = await getFeatures();
  const stores = pageStoreListings();
  const downloads = (features.appDownloads ? await fetchPublicDownloads() : null) ?? { files: [], updatedAt: null };
  if (downloads.files.length === 0 && stores.length === 0) notFound();
  const requestHeaders = await headers();
  const initialOs = detectDownloadOs(requestHeaders.get('user-agent') ?? '');
  const lang = langOf(locale);
  return (
    <>
      {stores.length > 0 ? <JsonLd data={storeAppsLd(lang, stores)} /> : null}
      <AppsDownloadPage locale={lang} downloads={downloads} stores={stores} initialOs={initialOs} />
    </>
  );
}
