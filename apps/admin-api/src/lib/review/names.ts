/**
 * Review rows as clients show them: the title, the channel and the people by name, in English and Arabic
 * (docs/specs/VIDEO-REVIEW.md §6), never an id. One api-videos lookup per page of rows (lib/moderation/reportMeta.ts);
 * when it cannot be read the names are null and the queue still opens. An item under a
 * takedown has a name for super admins only.
 *
 * `<field>` is the plain name (always given when there is one), `<field>_en` and `<field>_ar` the ones the
 * creator or the person wrote per language.
 */
import { ADMIN_LOOKUP_MAX_ITEMS, matchesSearchText, type AdminLookupText, type ReportableEntityType } from '@al-ummah/shared-types';
import { hiddenFrom, isHiddenItem } from '../moderation/takedown';
import { itemKey, lookupMany, type Lookup, type MetaEnv } from '../moderation/reportMeta';
import type { Reviewer, ReviewEnv, ReviewRow } from './queue';

type Named<K extends string> = Record<K | `${K}_en` | `${K}_ar`, string | null>;

/** A row without what only the server needs: a claim that lapsed is nobody's. */
export type ReviewView = Omit<ReviewRow, 'deciding_id' | 'deciding_by' | 'deciding_until' | 'thresholds'> &
  Named<'title' | 'channel_name' | 'assigned_to_name' | 'decided_by_name'> & { assigned_to_me: boolean };

interface Text {
  name: string | null;
  localized?: AdminLookupText;
}

const named = <K extends string>(key: K, text: Text | undefined): Named<K> =>
  ({
    [key]: text?.name ?? text?.localized?.en ?? text?.localized?.ar ?? null,
    [`${key}_en`]: text?.localized?.en ?? null,
    [`${key}_ar`]: text?.localized?.ar ?? null,
  }) as Named<K>;

/** What a row's subject is called by: an audio track by its video, an image by its channel or its account. */
function subjectOf(row: Pick<ReviewRow, 'subject_type' | 'subject_id'>): { type: ReportableEntityType | 'profile'; id: string } | null {
  const id = row.subject_id;
  switch (row.subject_type) {
    case 'video':
    case 'livestream':
      return { type: row.subject_type, id };
    case 'audio_track':
      return { type: 'video', id: id.split(':')[0]! };
    case 'post':
      return { type: 'post', id: id.slice(id.indexOf('/') + 1) };
    case 'avatar':
    case 'banner':
    case 'channel_design':
      return { type: 'channel', id };
    case 'profile_picture':
    case 'profile_banner':
      return { type: 'profile', id };
    default:
      return null;
  }
}

const itemText = (lookup: Lookup | null, type: ReportableEntityType, id: string): Text | undefined => {
  const item = lookup?.items.get(itemKey(type, id));
  return item?.found ? { name: item.title, localized: item.titleLocalized } : undefined;
};

const personText = (lookup: Lookup | null, id: string | null): Text | undefined => {
  const user = id ? lookup?.users.get(id) : undefined;
  return user?.found ? { name: user.displayName, localized: user.displayNameLocalized } : undefined;
};

const read = (env: ReviewEnv, items: { type: ReportableEntityType; id: string }[], users: (string | null)[]) =>
  lookupMany(env as unknown as MetaEnv, items, users.filter((id): id is string => !!id), true);

/** Whether somebody holds the review now. */
export const isClaimed = (row: Pick<ReviewRow, 'assigned_to' | 'claim_expires_at'>, now: Date): boolean =>
  !!row.assigned_to && !!row.claim_expires_at && row.claim_expires_at > now.toISOString();

/** What the rows' titles and channel names are looked up by. */
const itemsOf = (rows: ReviewRow[]): { type: ReportableEntityType; id: string }[] => [
  ...rows.map(subjectOf).flatMap((s) => (s && s.type !== 'profile' ? [{ type: s.type, id: s.id }] : [])),
  ...rows.flatMap((r) => (r.channel_id ? [{ type: 'channel' as const, id: r.channel_id }] : [])),
];

/** Rows looked up in one call: each has at most a subject and a channel. */
export const SEARCH_BATCH = ADMIN_LOOKUP_MAX_ITEMS / 2;

/**
 * The rows, in their order, whose title or channel name in either language matches `q` as the site search would. At most
 * SEARCH_BATCH rows, one lookup. A name the viewer may not see finds nothing. Null when the names cannot be read.
 */
export async function matchingRows(env: ReviewEnv, viewer: Reviewer, rows: ReviewRow[], q: string): Promise<ReviewRow[] | null> {
  const items = itemsOf(rows);
  const people = rows.map(subjectOf).flatMap((s) => (s?.type === 'profile' ? [s.id] : []));
  const [lookup, hidden] = await Promise.all([read(env, items, people), hiddenFrom(env.REPORTS_DB as never, viewer.roles, items)]);
  if (!lookup) return null;
  const words = (text: Text | undefined) => [text?.name, text?.localized?.en, text?.localized?.ar];
  const wordsOf = (type: ReportableEntityType, id: string) => (isHiddenItem(hidden, type, id) ? [] : words(itemText(lookup, type, id)));
  return rows.filter((row) => {
    const subject = subjectOf(row);
    const title = !subject ? [] : subject.type === 'profile' ? words(personText(lookup, subject.id)) : wordsOf(subject.type, subject.id);
    return matchesSearchText(q, ...title, ...(row.channel_id ? wordsOf('channel', row.channel_id) : []));
  });
}

/** The rows with their names, and the names of `others` (the people of the reviews' history). */
export async function viewsOf(env: ReviewEnv, viewer: Reviewer, rows: ReviewRow[], now: Date, others: (string | null)[] = []) {
  const subjects = rows.map(subjectOf);
  const items = itemsOf(rows);
  const people = rows.flatMap((r, i) => [isClaimed(r, now) ? r.assigned_to : null, r.decided_by, subjects[i]?.type === 'profile' ? subjects[i]!.id : null]);
  const [lookup, hidden] = await Promise.all([read(env, items, [...people, ...others]), hiddenFrom(env.REPORTS_DB as never, viewer.roles, items)]);
  const textOf = (type: ReportableEntityType, id: string) => (isHiddenItem(hidden, type, id) ? undefined : itemText(lookup, type, id));
  const views = rows.map((row, i): ReviewView => {
    const rest: Partial<ReviewRow> = { ...row };
    delete rest.deciding_id;
    delete rest.deciding_by;
    delete rest.deciding_until;
    delete rest.thresholds;
    const claimed = isClaimed(row, now);
    const subject = subjects[i];
    const title = !subject ? undefined : subject.type === 'profile' ? personText(lookup, subject.id) : textOf(subject.type, subject.id);
    return {
      ...(rest as Omit<ReviewRow, 'deciding_id' | 'deciding_by' | 'deciding_until' | 'thresholds'>),
      assigned_to: claimed ? row.assigned_to : null,
      claim_expires_at: claimed ? row.claim_expires_at : null,
      assigned_to_me: claimed && row.assigned_to === viewer.id,
      ...named('title', title),
      ...named('channel_name', row.channel_id ? textOf('channel', row.channel_id) : undefined),
      ...named('assigned_to_name', claimed ? personText(lookup, row.assigned_to) : undefined),
      ...named('decided_by_name', personText(lookup, row.decided_by)),
    };
  });
  return { views, decidedByName: (id: string | null) => named('decided_by_name', personText(lookup, id)) };
}

/** One person's name for an answer (`assignedToName`, `assignedToNameEn`, …). */
export async function personName(env: ReviewEnv, id: string | null): Promise<{ name: string | null; en: string | null; ar: string | null }> {
  const text = id ? personText(await read(env, [], [id]), id) : undefined;
  const n = named('n', text);
  return { name: n.n, en: n.n_en, ar: n.n_ar };
}
