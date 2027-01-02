/** `POST /api/ads/count` (docs/features/ads.md §Counting): five values, and nothing about the person. */
import type { AdCountMessage } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';

/** Sent once, beside whatever the page does next, and never again when it fails. Not `sendBeacon`, which would send our cookies along. */
export function sendAdCount({ creative, surface, platform, language, event }: AdCountMessage): void {
  if (navigator.webdriver) return;
  // As text, so the browser doesn't ask for permission first
  void fetch(`${getApiUrl()}/api/ads/count`, { method: 'POST', body: JSON.stringify({ creative, surface, platform, language, event }), headers: { 'Content-Type': 'text/plain' }, credentials: 'omit', keepalive: true }).catch(() => undefined);
}
