'use client';

import { ChevronRight, ExternalLink, type LucideIcon } from 'lucide-react';
import Link from '@/components/common/AppLink';

interface SettingsLinkCardProps {
  title: string;
  description: string;
  icon: LucideIcon;
  href: string;
  /** For a page outside this app: opens in a new tab, and this is read out after the title */
  newTabLabel?: string;
  testId?: string;
}

const CARD = 'c group flex h-full items-center gap-4 p-4 md:p-5 min-h-20 transition-colors hover:border-[var(--inline-edit-ring)]';
const TRAILING = 'h-5 w-5 shrink-0 text-muted-foreground group-hover:text-[var(--inline-edit-ring)]';

/** One destination of the Settings page. */
export function SettingsLinkCard({ title, description, icon: Icon, href, newTabLabel, testId = 'settings-section' }: SettingsLinkCardProps) {
  const text = (
    <>
      <Icon className="h-5 w-5 shrink-0 text-[var(--inline-edit-ring)]" aria-hidden="true" />
      <span className="flex-1 min-w-0">
        <span className="block font-semibold text-balance text-foreground">{title}</span>
        {newTabLabel && <span className="sr-only">({newTabLabel})</span>}
        <span className="block text-sm text-balance text-muted-foreground mt-0.5">{description}</span>
      </span>
    </>
  );
  if (newTabLabel) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" data-testid={testId} className={CARD}>
        {text}
        <ExternalLink className={`${TRAILING} rtl:-scale-x-100`} aria-hidden="true" />
      </a>
    );
  }
  return (
    <Link href={href} data-testid={testId} data-available="true" className={CARD}>
      {text}
      <ChevronRight className={`${TRAILING} rtl:rotate-180`} aria-hidden="true" />
    </Link>
  );
}
