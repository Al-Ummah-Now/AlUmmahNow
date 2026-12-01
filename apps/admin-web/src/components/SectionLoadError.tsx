'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ErrorAlert } from '@/components/ui';

export function SectionLoadError({ message, retry, testId, retryAction }: {
  message: string;
  retry: string;
  testId: string;
  retryAction?: () => Promise<void>;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <ErrorAlert testId={testId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>{message}</span>
        <button
          type="button"
          className="rounded border border-current px-3 py-1 font-medium focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-60"
          disabled={pending}
          onClick={() => startTransition(() => retryAction ? retryAction() : router.refresh())}
        >
          {retry}
        </button>
      </div>
    </ErrorAlert>
  );
}
