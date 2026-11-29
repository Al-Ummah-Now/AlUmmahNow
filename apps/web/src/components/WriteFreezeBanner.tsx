'use client';

import {useEffect, useState} from 'react';

export function WriteFreezeBanner({apiUrl, locale}: {apiUrl: string; locale: string}) {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (!apiUrl) return;
    let current: AbortController | undefined;
    const refresh = () => {
      current?.abort();
      const request = new AbortController();
      current = request;
      void Promise.resolve()
        .then(() => fetch(new URL('/public/maintenance', apiUrl), {cache: 'no-store', signal: request.signal}))
        .then(response => response.ok ? response.json() as Promise<{active?: boolean; messages?: Record<string, unknown>}> : null)
        .then(data => {
          if (!data || request.signal.aborted) return;
          const text = data.messages?.[locale === 'ar' ? 'ar' : 'en'];
          setMessage(data.active && typeof text === 'string' ? text : null);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      current?.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [apiUrl, locale]);

  return message ? <div role="status" className="px-4 py-3 text-center border-b border-border bg-brand-soft text-brand-ink">{message}</div> : null;
}
