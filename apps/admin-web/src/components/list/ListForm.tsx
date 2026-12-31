'use client';

/**
 * A list's filters as a GET form, so they live in the URL. Submitted while an earlier change of the list is still under
 * way, it adds the fields changed since to that one (lib/list/pending-address.ts).
 *
 * `values`: the filters the server drew the fields with. The fields are drawn anew when these change from elsewhere (a
 * link, Back, Clear), not when they are what this form asked for: by then something else may be typed or open in it.
 */
import Form from 'next/form';
import { useCallback, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { filtersOf, noteMove, onTopOfMove } from '@/lib/list/pending-address';

type FormProps = Omit<Parameters<typeof Form>[0], 'action' | 'ref' | 'onSubmit'> & { action: string; values?: unknown };

const entries = (form: HTMLFormElement) => [...new FormData(form)].filter((entry): entry is [string, string] => typeof entry[1] === 'string');

export function ListForm({ action, values, children, ...props }: FormProps) {
  const router = useRouter();
  const search = useSearchParams()?.toString() ?? '';
  const drawn = JSON.stringify(values ?? null);
  const [asked, setAsked] = useState<string | null>(null);
  const [version, setVersion] = useState({ drawn, key: 0 });
  if (version.drawn !== drawn) setVersion({ drawn, key: version.key + (asked === filtersOf(`?${search}`) ? 0 : 1) });

  /** Each field as it was sent last, or drawn: what differs from it was changed since */
  const sent = useRef<Map<string, string>>(new Map());
  const mounted = useCallback((form: HTMLFormElement | null) => {
    if (form) sent.current = new Map(entries(form));
  }, []);

  return (
    <Form
      {...props}
      key={version.key}
      ref={mounted}
      action={action}
      onSubmit={(event) => {
        const now = entries(event.currentTarget);
        const own = [...new Set([...sent.current.keys(), ...now.map(([name]) => name)])].filter((name) => (sent.current.get(name) ?? '') !== (new Map(now).get(name) ?? ''));
        const href = `${action}?${new URLSearchParams(now).toString()}`;
        const to = onTopOfMove(href, own);
        sent.current = new Map(now);
        // Also what the earlier change added: then the fields have to be drawn anew to show it
        setAsked(filtersOf(to) === filtersOf(href) ? filtersOf(to) : null);
        noteMove(to);
        if (to === href) return;
        event.preventDefault();
        router.push(to);
      }}
    >
      {children}
    </Form>
  );
}
