import Link from '@/components/AppLink';
import type { Translator } from '@/i18n/translate';

/**
 * Related settings (owner, 2026-12-06: "if a setting is related to other settings, it should have
 * links to it"). A link opens the exact setting: `?focus=<anchor>#<anchor>`. The hash scrolls when
 * the admin is signed in; the query survives the sign-in redirect (login-flow keeps the path and
 * query, never the hash), and FocusTarget scrolls to and highlights the setting from either.
 * A setting the admin may not open is plain text, never a dead link.
 */
export interface RelatedSetting {
  /** Stable key for tests: the anchor, or the anchor with its page. */
  id: string;
  /** The page: a path, with its own query when it has one (/costs?vendor=cloudflare). */
  path: string;
  /** The element id on that page; none opens the page itself. */
  anchor?: string;
  label: string;
  /** May this admin open it? false shows plain text with `why`. */
  allowed: boolean;
  /** Said beside a setting that is not a link (who can open it, or where it lives instead). */
  why?: string;
}

/** The link to a setting: the page with ?focus= for the redirect and #anchor for the browser. */
export function relatedHref(path: string, anchor?: string): string {
  if (!anchor) return path;
  const [base, hash] = path.split('#');
  return `${base}${base!.includes('?') ? '&' : '?'}focus=${encodeURIComponent(anchor)}#${hash ?? anchor}`;
}

export function RelatedSettings({ items, t, title, testId = 'related-settings' }: { items: RelatedSetting[]; t: Translator; title?: string; testId?: string }) {
  if (!items.length) return null;
  return (
    <nav aria-label={title ?? t('costs.related.title')} className="text-sm" data-testid={testId}>
      <p className="font-medium text-fg">{title ?? t('costs.related.title')}</p>
      <ul className="mt-1 flex flex-col gap-1">
        {items.map((s) => (
          <li key={s.id} className="min-w-0" data-testid={`${testId}-${s.id}`} data-allowed={s.allowed ? 'true' : 'false'}>
            {s.allowed ? (
              <Link href={relatedHref(s.path, s.anchor)} className="text-accent underline-offset-2 hover:underline">
                {s.label}
              </Link>
            ) : (
              <span className="text-fg">{s.label}</span>
            )}
            {s.why && <span className="text-fg-muted"> · {s.why}</span>}
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The Costs filter a settings page's costs live under (the reverse of the Costs page's related settings). */
const COSTS_FOR = {
  workers_ai: { path: '/costs?vendor=cloudflare&product=workers_ai', label: 'costs.related.backWorkersAi' },
  deepl: { path: '/costs?vendor=deepl', label: 'costs.related.backDeepl' },
  containers: { path: '/costs?vendor=cloudflare&product=containers', label: 'costs.related.backContainers' },
  budget: { path: '/costs', label: 'costs.related.backBudget' },
} as const;

/** Links from a settings page back to its costs; plain text for an admin without ops:read. */
export function costsLinks(kinds: (keyof typeof COSTS_FOR)[], canReadOps: boolean, t: Translator): RelatedSetting[] {
  return kinds.map((k) => ({
    id: `costs-${k}`,
    path: COSTS_FOR[k].path,
    anchor: k === 'budget' ? 'costs-budget' : 'costs-ledger',
    label: t(COSTS_FOR[k].label),
    allowed: canReadOps,
    why: canReadOps ? undefined : t('costs.related.opsOnly'),
  }));
}
