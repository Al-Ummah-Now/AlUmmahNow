/**
 * The public Apps download page on the videos site (`/{locale}/apps`).
 * Returns 404 when the `appDownloads` feature switch is off (product-rules "Hidden when off").
 */
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { detectDownloadOs } from '@al-ummah/shared-types';
import { AppsDownloadPage } from '@/components/apps/AppsDownloadPage';
import { APPS_COPY, type AppLocale } from '@/lib/apps/copy';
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
  if (!features.appDownloads) return {};
  return {
    title: copy.title,
    description: copy.lead,
    alternates: { canonical: `/${l}/apps`, languages: { en: '/en/apps', ar: '/ar/apps' } },
  };
}

export default async function AppsPage({ params }: { params: Params }) {
  const { locale } = await params;
  const features = await getFeatures();
  if (!features.appDownloads) notFound();

  const downloads = await fetchPublicDownloads();
  if (!downloads || downloads.files.length === 0) notFound();
  const requestHeaders = await headers();
  const initialOs = detectDownloadOs(requestHeaders.get('user-agent') ?? '');
  return <AppsDownloadPage locale={langOf(locale)} downloads={downloads} initialOs={initialOs} />;
}
