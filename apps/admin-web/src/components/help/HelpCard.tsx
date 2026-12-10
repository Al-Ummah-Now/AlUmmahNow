/**
 * A card with its "!" (owner rule 2026-12-09): renders the card element itself, marked
 * `data-help-card`, with the CardHelp button as its first child. aun-help.css pins the button to the
 * card's top end corner (top right, top left in Arabic) and keeps the card's first line clear of it,
 * so it sits in the same place on every card however long the title is. No hooks: server and client
 * components both use it. The card coverage test fails on a card that is not a HelpCard
 * (test/card-help.test.ts).
 */
/*
 * A card that is a term and its value inside a <dl> (a tile: `<HelpCard as="div" dl>` around a <dt>
 * and its <dd>) takes `dl`: such a group may hold only <dt> and <dd> elements, so the "!" goes in a <dd>
 * of its own after the value. It is pinned to the same corner, and the term keeps clear of it.
 */
import type { HelpId } from '@/lib/help/ids';
import { CardHelp } from './Tip';

type CardTag = 'section' | 'div' | 'article' | 'aside' | 'li' | 'header' | 'form' | 'p';

export function HelpCard({
  as = 'section',
  help,
  dl = false,
  className,
  children,
  ...rest
}: {
  as?: CardTag;
  help: HelpId;
  /** A <dt>/<dd> group inside a <dl>: the "!" goes in its own trailing <dd> */
  dl?: boolean;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'className' | 'onSubmit'> &
  // A form card keeps its form props
  Pick<React.FormHTMLAttributes<HTMLFormElement>, 'onSubmit' | 'noValidate' | 'action' | 'method'> &
  Record<`data-${string}`, string | number | boolean | undefined>) {
  const Tag = as as 'section';
  return (
    <Tag {...rest} className={`aun-help-card ${dl ? 'aun-help-card-dl ' : ''}${className ?? ''}`} data-help-card={help}>
      {!dl && <CardHelp id={help} />}
      {children}
      {dl && (
        <dd className="aun-card-help-dd">
          <CardHelp id={help} />
        </dd>
      )}
    </Tag>
  );
}
