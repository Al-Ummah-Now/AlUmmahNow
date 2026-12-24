'use client';

import { FriendlyError } from '@/components/errors/FriendlyError';

/** Errors in any page under /[locale]: reported, then a friendly screen inside the site layout. */
export default function LocaleError({ error, reset, retry }: { error: Error & { digest?: string }; reset: () => void; retry?: () => void }) {
  return <FriendlyError error={error} reset={reset} retry={retry} boundary="locale" />;
}
