/**
 * A person or an item by name (issue #745), with its id one hover away (its tooltip) and selectable
 * (MonoId). A user nothing is known about reads "Unknown user", its id in a copyable detail (CopyId,
 * a client component). No hooks here: used by server pages and by client components alike.
 * In a table (`copy`) a person gets the shared cell's copy button for their email, or their id when no
 * email is known, and an item the one for its id.
 */
import { Tip } from '@/components/help/Tip';
import { TipLink } from '@/components/help/TipLink';
import { MonoId } from '@/components/content/parts';
import { CopyId } from './CopyId';
import { EmailText } from '@/components/EmailText';
import { CellRich } from '@/components/list/Cell';
import type { ItemView, PersonView } from './audit-model';

const nameLink = 'inline-block min-h-6 text-link hover:underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded';
/** A link in a sentence's words: it breaks like them (WCAG 2.5.8 exempts a link inline in text), and is underlined,
 *  so it is told from the words around it by more than its colour (WCAG 1.4.1, axe link-in-text-block) */
const sentenceLink = nameLink.replace('inline-block min-h-6', 'inline').replace('hover:underline', 'underline decoration-1');

export function PersonName({ person, showEmail = true, showId = false, copy = false, testId }: { person: PersonView; showEmail?: boolean; showId?: boolean; copy?: boolean; testId?: string }) {
  // An unknown user's id already has its own Copy (CopyId)
  if (copy && !person.system && !person.unknown) {
    const email = person.labelIsEmail ? person.label : person.email;
    return (
      <CellRich value={email || person.id} kind={email ? 'email' : 'id'} className="aun-cell-wrap aun-cell-inline">
        <PersonName person={person} showEmail={showEmail} showId={showId} testId={testId} />
      </CellRich>
    );
  }
  if (person.system) {
    return (
      <Tip text={person.id} className="text-fg-muted" data-testid={testId} data-user-id={person.id}>
        {person.label}
      </Tip>
    );
  }
  // The name alone flows with a sentence's words ("Started by Amina Yusuf in a bulk run")
  const alone = !person.unknown && !(showEmail && person.email) && !showId;
  return (
    <span className={alone ? 'min-w-0' : 'inline-flex flex-wrap items-baseline gap-x-1.5 min-w-0'} data-testid={testId} data-user-id={person.id}>
      {person.href ? (
        <TipLink href={person.href} className={`own-dir ${alone ? sentenceLink : nameLink} ${person.labelIsEmail ? '' : 'break-words'}`} tip={person.id} dir={person.labelIsEmail ? 'ltr' : 'auto'}>
          {person.labelIsEmail ? <EmailText email={person.label} /> : person.label}
        </TipLink>
      ) : person.labelIsEmail ? (
        <EmailText email={person.label} />
      ) : (
        <span className="own-dir" dir="auto">{person.label}</span>
      )}
      {person.unknown && <CopyId id={person.id} />}
      {showEmail && person.email && (
        <EmailText email={person.email} className="text-fg-muted text-xs" />
      )}
      {showId && !person.unknown && <MonoId value={person.id} />}
    </span>
  );
}

export function ItemName({ item, showId = false, copy = false, testId }: { item: ItemView; showId?: boolean; copy?: boolean; testId?: string }) {
  if (copy && !item.unknown) {
    return (
      <CellRich value={item.id} kind="id" className="aun-cell-wrap aun-cell-inline">
        <ItemName item={item} showId={showId} testId={testId} />
      </CellRich>
    );
  }
  const named = item.label !== item.id;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5 min-w-0" data-testid={testId} data-item-kind={item.kind} data-item-id={item.id}>
      {item.href ? (
        <TipLink href={item.href} className={`own-dir ${nameLink} break-words`} tip={item.id} dir={named ? 'auto' : 'ltr'}>
          {named ? item.label : <MonoId value={item.id} inControl />}
        </TipLink>
      ) : named ? (
        <Tip className="own-dir" text={item.id} dir="auto">
          {item.label}
        </Tip>
      ) : (
        <MonoId value={item.id} />
      )}
      {item.unknown && <CopyId id={item.id} />}
      {showId && named && !item.unknown && <MonoId value={item.id} />}
    </span>
  );
}
