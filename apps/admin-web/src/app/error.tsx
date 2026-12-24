'use client';

import { useLanguage } from '@/i18n/I18nProvider';
import { BoundaryError } from '@/components/FriendlyError';

/** A page outside the admin layout (login, access denied) failed. */
export default function AppError({ error, reset, retry }: { error: Error & { digest?: string }; reset: () => void; retry?: () => void }) {
  const { locale } = useLanguage();
  return <BoundaryError error={error} reset={reset} retry={retry} locale={locale} />;
}
