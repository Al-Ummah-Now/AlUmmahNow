'use client';

import { useLanguage } from '@/i18n/I18nProvider';
import { BoundaryError } from '@/components/FriendlyError';

/** A page inside the admin layout failed: the nav stays, the page shows the friendly screen. */
export default function ProtectedError({ error, reset, retry }: { error: Error & { digest?: string }; reset: () => void; retry?: () => void }) {
  const { locale } = useLanguage();
  return <BoundaryError error={error} reset={reset} retry={retry} locale={locale} inline />;
}
