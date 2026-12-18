/**
 * The admin guide's breadcrumb: Admin guide › area › … › this page. The separators point along the reading
 * direction (‹ in Arabic). Plain markup, so the article (server) and the help panel (client) share it.
 */
import Link from '@/components/AppLink';
import { Icon } from '@/components/shell/icons';

const link = 'text-fg underline underline-offset-2 hover:text-link focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded';

export function HelpCrumbs({ trail, current, label, className = '' }: { trail: { href: string; label: string; helpId?: string }[]; current: string; label: string; className?: string }) {
  return (
    <nav aria-label={label} className={`text-sm ${className}`} data-testid="help-breadcrumbs">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {trail.map((c) => (
          <li key={c.href} className="flex items-center gap-1.5">
            <Link href={c.href} data-help-id={c.helpId} className={link}>
              {c.label}
            </Link>
            <Icon name="chevron" className="size-3.5 text-fg-muted rtl:-scale-x-100" />
          </li>
        ))}
        <li aria-current="page" className="text-fg-muted">
          {current}
        </li>
      </ol>
    </nav>
  );
}
