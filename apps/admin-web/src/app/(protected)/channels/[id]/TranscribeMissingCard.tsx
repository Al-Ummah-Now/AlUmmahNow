'use client';

import type { ComponentProps } from 'react';
import { previewTranscribe, readTranscribeRun, retryTranscribe, startTranscribe } from '@/lib/api/transcribe-missing';
import { TranscribeMissingPanel } from './TranscribeMissingPanel';

const api = { preview: previewTranscribe, read: readTranscribeRun, start: startTranscribe, retry: retryTranscribe };

/** The panel with its calls (it takes them as a prop, so it renders without the API client). */
export function TranscribeMissingCard(props: Omit<ComponentProps<typeof TranscribeMissingPanel>, 'api'>) {
  return <TranscribeMissingPanel {...props} api={api} />;
}
