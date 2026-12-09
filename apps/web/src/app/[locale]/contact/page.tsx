import type { Metadata } from 'next';
import { CONTACT_AR, CONTACT_EN } from '@al-ummah/shared-types';
import { ContactPage, type ContactInitialParams } from '@/components/contact/ContactPage';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const c = locale === 'ar' ? CONTACT_AR : CONTACT_EN;
  return { title: c.title, description: c.lead };
}

const firstParam = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

export default async function ContactRoute({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // Read query params on the server instead of wrapping ContactPage in <Suspense> for useSearchParams:
  // avoids streaming/re-rendering a second <main data-testid="contact-page"> during hydration (#803).
  const sp = await searchParams;
  const initialParams: ContactInitialParams = {
    topic: firstParam(sp.topic),
    from: firstParam(sp.from),
    ref: firstParam(sp.ref),
    lang: firstParam(sp.lang),
  };
  return <ContactPage initialParams={initialParams} />;
}
