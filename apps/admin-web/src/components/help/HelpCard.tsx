/**
 * A card with its "!" (owner rule 2026-12-09): renders the card element itself, marked
 * `data-help-card`, with the CardHelp button as its first child. aun-help.css pins the button to the
 * card's top end corner (top right, top left in Arabic) and keeps the card's first line clear of it,
 * so it sits in the same place on every card however long the title is. No hooks: server and client
 * components both use it. The card coverage test fails on a card that is not a HelpCard
 * (test/card-help-coverage.test.ts).
 */
import type { HelpId } from '@/lib/help/ids';
import { CardHelp } from './Tip';

type CardTag = 'section' | 'div' | 'article' | 'aside' | 'li' | 'header';

export function HelpCard({
  as = 'section',
  help,
  className,
  children,
  ...rest
}: {
  as?: CardTag;
  help: HelpId;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'className'> & Record<`data-${string}`, string | number | boolean | undefined>) {
  const Tag = as as 'section';
  return (
    <Tag {...rest} className={`aun-help-card ${className ?? ''}`} data-help-card={help}>
      <CardHelp id={help} />
      {children}
    </Tag>
  );
}
