'use client';

/**
 * A link whose tooltip says more than its text (a person's id or address, an item's id): the link is
 * its own trigger (useControlTip), so it adds no tab stop. A client component with plain props, so
 * server pages render it too.
 */
import Link from '@/components/AppLink';
import { useControlTip } from './Tip';

export function TipLink({ tip, href, className, dir, children }: { tip: string; href: string; className?: string; dir?: 'ltr' | 'rtl' | 'auto'; children?: React.ReactNode }) {
  const control = useControlTip(tip);
  return (
    <>
      <Link {...control.props} href={href} className={className} dir={dir}>
        {children}
      </Link>
      {control.bubble}
    </>
  );
}
