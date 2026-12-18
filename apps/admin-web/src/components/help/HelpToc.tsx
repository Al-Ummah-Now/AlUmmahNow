'use client';

/**
 * An article's contents (wiki AUN-ADMIN-HELP "An article, wiki style"): in the right column on wide
 * screens, following the section being read; on a phone, folded into an "On this page" button at the top.
 */
import { useEffect, useState } from 'react';

export interface TocItem {
  id: string;
  label: string;
  level: number;
}

const link = 'block rounded py-1 text-sm hover:text-link focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';

function useActive(items: TocItem[]): string | null {
  const [active, setActive] = useState<string | null>(items[0]?.id ?? null);
  useEffect(() => {
    const els = items.map((i) => document.getElementById(i.id)).filter((e): e is HTMLElement => !!e);
    if (!els.length || typeof IntersectionObserver === 'undefined') return;
    const onScroll = () => {
      // The last heading above the top third of the screen is the section being read
      const line = window.innerHeight / 3;
      let current = els[0].id;
      for (const el of els) if (el.getBoundingClientRect().top <= line) current = el.id;
      setActive(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [items]);
  return active;
}

export function HelpToc({ items, title, variant }: { items: TocItem[]; title: string; variant: 'rail' | 'fold' }) {
  const active = useActive(variant === 'rail' ? items : []);
  if (!items.length) return null;
  const list = (
    <ul className="mt-2 border-s border-border">
      {items.map((i) => {
        const on = variant === 'rail' && i.id === active;
        return (
          <li key={i.id} className={i.level > 2 ? 'ps-3' : ''}>
            <a
              href={`#${i.id}`}
              aria-current={on ? 'location' : undefined}
              className={`${link} -ms-px border-s-2 ps-3 ${on ? 'border-[color:var(--color-accent)] font-semibold text-fg' : 'border-transparent text-fg-muted'}`}
            >
              {i.label}
            </a>
          </li>
        );
      })}
    </ul>
  );
  if (variant === 'fold') {
    return (
      <details className="rounded-lg border border-border bg-surface-2 px-3 py-2" data-testid="help-toc-fold">
        <summary className="cursor-pointer text-sm font-semibold text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">{title}</summary>
        {list}
      </details>
    );
  }
  return (
    <nav aria-labelledby="help-toc-title" data-testid="help-toc">
      <h2 id="help-toc-title" className="text-xs font-semibold uppercase tracking-wider text-fg-muted rtl:text-sm rtl:normal-case rtl:tracking-normal">
        {title}
      </h2>
      {list}
    </nav>
  );
}
