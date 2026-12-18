'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ErrorAlert } from '@/components/ui';

const retryButtonClass = 'rounded border border-current px-3 py-1 font-medium focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary';

function RetryButton({ label, action }: { label: string; action: () => Promise<void> | void }) {
  const [pending, startTransition] = useTransition();
  return (
    <button type="button" className={retryButtonClass} disabled={pending} onClick={() => startTransition(async () => { await action(); })}>
      {label}
    </button>
  );
}

/** Retry for a server-rendered section: re-runs the page's server loads */
function RefreshRetryButton({ label }: { label: string }) {
  const router = useRouter();
  return <RetryButton label={label} action={() => router.refresh()} />;
}

/**
 * One section of a page failed to load: says so with a Retry, while the rest of the page renders.
 * With `retryAction` (a client section's own refetch) Retry calls it; without, Retry refreshes the page's server data.
 */
export function SectionLoadError({ message, retry, testId, retryAction }: {
  message: string;
  retry: string;
  testId: string;
  retryAction?: () => Promise<void>;
}) {
  return (
    <ErrorAlert testId={testId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>{message}</span>
        {retryAction ? <RetryButton label={retry} action={retryAction} /> : <RefreshRetryButton label={retry} />}
      </div>
    </ErrorAlert>
  );
}
