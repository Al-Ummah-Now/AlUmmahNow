/**
 * The texts that only one page's client components use. Every admin page loads all other texts, in both languages, so
 * each new page made all of them heavier. A section in PAGE_TEXTS is left out of the browser's files (the alias in
 * next.config.ts), and its page hands over the one language it is in:
 *
 *   <PageTexts of="jobsDash"><JobsDashboard /></PageTexts>
 *
 * Server components have all texts as before. A new section: its own two files in messages/, imported in en.ts and ar.ts
 * as '@/i18n/messages/…', and its name here. test/page-texts.test.ts finds a page that forgot to hand them over.
 */
import { OwnTexts } from './I18nProvider';
import type { PAGE_TEXTS } from './page-texts';
import { getLocale } from './server';
import { getMessages } from './translate';

export async function PageTexts({ of, children }: { of: keyof typeof PAGE_TEXTS; children: React.ReactNode }) {
  return <OwnTexts texts={{ [of]: getMessages(await getLocale())[of] }}>{children}</OwnTexts>;
}
