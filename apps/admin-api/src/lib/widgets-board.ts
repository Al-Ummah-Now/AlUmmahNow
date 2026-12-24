/**
 * The sections an app asked for by name (AlUmmahNowTools' desktop widgets): who may see each, how long it is kept, and its
 * reader (lib/widgets-sections.ts). Only the sections asked for are read, in one request.
 */
import { answer, kept, type Cached, type SectionAnswer, type Shelf, type WidgetsEnv } from './widgets';
import { logger } from './logger';
import { hasAdminRole, hasModeratorRole, hasPermission, normalizeRoles } from './roles';
import {
  WIDGET_PERIODS, approvalsRow, attentionDetail, cloudDetail, contentDetail, costsDetail, healthDetail, jobsDetail, liveDetail, newsletterDetail, playbackDetail, usersDetail, videosDetail, visitsDetail,
  type AttentionDetail, type AttentionKind, type Keep, type SectionContext, type WidgetAccess, type WidgetPeriod,
} from './widgets-sections';

/** Sections that move by the minute; an app that follows them nearly live asks once a minute */
export const FRESH_S = 50;
/** The costs are collected every hour; both of their widgets are one kept read (`costs-ledger`) */
const COSTS_S = 600;
/** Counts of everything there is, or over many days */
const HOUR_S = 3600;

interface Section {
  /** The rule of the admin page it comes from */
  may: (roles: readonly string[]) => boolean;
  /** When the figures can be newer, told to the app; the answer itself is kept as long, or `storeS` when a part of it is */
  keepS: (days: WidgetPeriod) => number;
  storeS?: number;
  read: (c: SectionContext) => Promise<object>;
  /** Shows the days it is asked for; one that does not is the same whatever is asked */
  period: boolean;
  /** What of it depends on the roles, so that one admin's answer is never another's */
  shared: (access: WidgetAccess) => string;
}

const staff = (roles: readonly string[]) => hasAdminRole(roles) || hasModeratorRole(roles);
const always = (seconds: number) => () => seconds;
const same = () => '';

export const SECTIONS = {
  users: { may: staff, keepS: always(FRESH_S), read: usersDetail, period: true, shared: same },
  visits: { may: staff, keepS: always(FRESH_S), read: visitsDetail, period: true, shared: same },
  costs: { may: (r) => hasPermission(r, 'ops:read'), keepS: always(COSTS_S), storeS: FRESH_S, read: costsDetail, period: false, shared: same },
  attention: { may: staff, keepS: always(FRESH_S), read: attentionDetail, period: false, shared: (a) => `${a.superAdmin ? 'super' : 'staff'}:${Object.entries(a.attention).filter(([kind, on]) => on && kind !== 'approvals').map(([kind]) => kind).sort().join(',')}` },
  health: { may: (r) => hasPermission(r, 'status:manage'), keepS: always(FRESH_S), read: healthDetail, period: false, shared: same },
  live: { may: staff, keepS: always(FRESH_S), read: liveDetail, period: false, shared: same },
  playback: { may: (r) => hasPermission(r, 'media:manage'), keepS: always(FRESH_S), read: playbackDetail, period: true, shared: same },
  // Ninety days of every viewed video is the largest read here
  videos: { may: staff, keepS: (days) => (days === 90 ? 3 * HOUR_S : HOUR_S), read: videosDetail, period: true, shared: same },
  content: { may: staff, keepS: always(HOUR_S), read: contentDetail, period: true, shared: (a) => (a.storage ? 'storage' : '') },
  jobs: { may: (r) => hasPermission(r, 'ops:read'), keepS: always(FRESH_S), read: jobsDetail, period: false, shared: (a) => (a.superAdmin ? 'super' : 'admin') },
  cloud: { may: (r) => hasPermission(r, 'ops:read'), keepS: always(COSTS_S), storeS: FRESH_S, read: cloudDetail, period: false, shared: same },
  newsletter: { may: (r) => hasPermission(r, 'newsletter:manage'), keepS: always(HOUR_S), read: newsletterDetail, period: true, shared: same },
} as const satisfies Record<string, Section>;
export type BoardSection = keyof typeof SECTIONS;
export const BOARD_SECTIONS = Object.keys(SECTIONS) as BoardSection[];

/** `keepS`: when asking again can bring anything new. `days`: the period shown, for a section that has one. */
export type BoardAnswer = SectionAnswer<object> & { keepS?: number; days?: WidgetPeriod };
export type Asked = Partial<Record<BoardSection, WidgetPeriod>>;

/** The sections named in the query (`?users=30&live=1`), each with its days; null when none is, a message when one is wrong. */
export function askedOf(query: Record<string, string>): Asked | string | null {
  const asked: Asked = {};
  for (const name of BOARD_SECTIONS) {
    const value = query[name];
    if (value === undefined) continue;
    if (!SECTIONS[name].period) asked[name] = 30;
    else if (WIDGET_PERIODS.some((d) => String(d) === value)) asked[name] = Number(value) as WidgetPeriod;
    else return `${name} must be one of ${WIDGET_PERIODS.join(', ')} days`;
  }
  return Object.keys(asked).length ? asked : null;
}

/** What the roles open on the widgets, row by row; each row has the rule of its own page. */
export function accessOf(given: readonly string[] | undefined): WidgetAccess {
  const roles = normalizeRoles(given);
  const isStaff = staff(roles);
  const attention: Record<AttentionKind, boolean> = {
    errors: hasPermission(roles, 'errors:read'),
    jobs: hasPermission(roles, 'ops:read'),
    reports: isStaff,
    reviews: hasPermission(roles, 'review:decide'),
    kids: hasPermission(roles, 'review:decide'),
    signals: isStaff,
    appeals: isStaff,
    contact: hasPermission(roles, 'contact:read'),
    tiers: hasAdminRole(roles),
    categories: hasAdminRole(roles),
    approvals: hasAdminRole(roles),
  };
  return { superAdmin: roles.includes('super_admin'), storage: hasPermission(roles, 'ops:read'), attention };
}

export interface BoardRequest {
  actorId: string;
  roles: readonly string[] | undefined;
  asked: Asked;
  now?: number;
  cache?: Cached;
  defer?: (work: Promise<unknown>) => void;
}

export async function widgetBoard(env: WidgetsEnv, { actorId, roles: given, asked, now = Date.now(), cache, defer = () => undefined }: BoardRequest): Promise<Partial<Record<BoardSection, BoardAnswer>>> {
  const roles = normalizeRoles(given);
  const access = accessOf(roles);
  const shelf: Shelf = { env, cache, defer };
  // Two sections that read the same part in one request wait for one read of it
  const parts = new Map<string, Promise<unknown>>();
  const keep: Keep = <T>(part: string, seconds: number, read: () => Promise<T>) => {
    const had = parts.get(part) ?? kept(shelf, encodeURIComponent(`part:${part}`), seconds, read);
    parts.set(part, had);
    return had as Promise<T>;
  };
  const one = async (name: BoardSection): Promise<BoardAnswer> => {
    const section: Section = SECTIONS[name];
    if (!section.may(roles)) return { state: 'forbidden' };
    const days = asked[name]!;
    const c: SectionContext = { env, now, days, actorId, access, keep };
    const keepS = section.keepS(days);
    const key = `board:${name}|${section.period ? days : ''}|${section.shared(access)}`;
    const out = await answer(shelf, encodeURIComponent(key), section.storeS ?? keepS, now, () => section.read(c));
    if (out.state !== 'ok') return out;
    const whole = { ...out, keepS, ...(section.period ? { days } : {}) };
    return name === 'attention' && access.attention.approvals ? withApprovals(whole as BoardAnswer & AttentionDetail, c) : whole;
  };
  const names = BOARD_SECTIONS.filter((name) => asked[name]);
  const answers = await Promise.all(names.map(one));
  return Object.fromEntries(names.map((name, i) => [name, answers[i]!]));
}

/** The admin's own row, read for each request; without it the others stand. */
async function withApprovals<T extends AttentionDetail>(out: T, c: SectionContext): Promise<T> {
  try {
    return { ...out, rows: [...out.rows, await approvalsRow(c)] };
  } catch (error) {
    logger.warn('[Widgets] The approvals could not be read', { error: error instanceof Error ? error.message : String(error) });
    return out;
  }
}
