/** @jest-environment node */
/**
 * Every link the server puts in a notification opens a page that exists.
 *
 * LINKS lists what each notificationKey is sent with. The links are read from the servers' source, so a new
 * or changed one fails here until it is listed, and a listed one fails when no page answers it.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { NOTIFICATION_KEYS, STAFF_ALERT_PATHS } from '@al-ummah/shared-types';
import { STUDIO_REDIRECTS } from '@/lib/studio/redirects';
import { adminReviewUrl } from '../admin-review';

const ROOT = path.join(__dirname, '../../../../../..');
const SITE = path.join(ROOT, 'apps/web/src/app/[locale]');
const ADMIN = path.join(ROOT, 'apps/admin-web/src/app/(protected)');
/** What sends notifications. */
const SOURCES = ['apps/api-videos/src', 'apps/processor/src', 'apps/scheduler/src', 'apps/admin-api/src', 'packages/shared-types/src'];

const TEAM = '/settings/channel/:x/team';
const MOVE = ['/channel-moves/:x'];
const COLLABORATION = '/studio/collaborations/:x';
const COLLABORATION_OWNER = ['/studio/video/:x/edit', '/studio/:x/content/live/:x'];
const BLURRED_PICTURE = ['/studio/video/:x/edit', '/studio', '/settings/public-profile', '/studio/:x/content/posts', '/studio/:x/customisation/profile'];
const LINKS: Record<(typeof NOTIFICATION_KEYS)[number], string[]> = {
  newVideo: ['/video/:x'],
  liveStarted: ['/live/:x'],
  liveSoon: ['/live/:x'],
  premiereCancelled: ['/studio/:x/content/live', '/live/:x'],
  newPost: ['/post/:x'],
  commentReply: ['/post/:x', '/video/:x'],
  newComment: ['/video/:x'],
  postCommentHeld: ['/studio/:x/comments?tab=held'],
  videoCommentHeld: ['/studio/:x/comments?tab=held', '/video/:x'],
  commentEditHeld: ['/studio/:x/comments?tab=held'],
  newSubscriber: ['/channels/:x'],
  uploadReady: ['/video/:x'],
  uploadFailed: ['/video/:x/edit'],
  uploadExpiring: ['/upload?resume=:x&title=:x&size=:x&channel=:x'],
  accountWarning: ['/community-guidelines'],
  reviewApproved: ['/studio/video/:x/edit', '/studio/:x/content/live/:x', '/studio', '/studio/:x/content/posts'],
  reviewRejected: ['/studio/video/:x/edit', '/studio/:x/content/live/:x', '/studio', '/studio/:x/content/posts'],
  reviewNeeded: ['/moderation/review/:x'],
  youtubeImportFinished: ['/studio/:x/content/youtube?import=:x'],
  channelInviteReceived: ['/settings/channel-invites'],
  channelInviteAccepted: [TEAM],
  channelRoleChanged: [TEAM, '/studio/:x'],
  channelMemberRemoved: ['/channels/:x'],
  channelMemberLeft: [TEAM],
  tierRequestApproved: ['/upgrade'],
  tierRequestDeclined: ['/upgrade'],
  tierRequestReceived: ['/upgrade'],
  tierChanged: ['/upgrade'],
  channelMovedIn: ['/channels/:x'],
  channelMovedOutByTeam: ['/channels/:x'],
  channelMovedOutByTeamWithReason: ['/channels/:x'],
  channelHandleChangedByTeam: ['/channels/:x'],
  channelDesignResetByTeam: ['/studio/:x/customisation/design'],
  channelMoveOffered: MOVE,
  channelMoveAccepted: MOVE,
  channelMoveDeclined: MOVE,
  channelMoveCancelled: MOVE,
  channelMoveStopped: MOVE,
  collaborationInvited: [COLLABORATION],
  collaborationAccepted: COLLABORATION_OWNER,
  collaborationDeclined: COLLABORATION_OWNER,
  collaborationWithdrawn: COLLABORATION_OWNER,
  collaborationRemoved: [COLLABORATION],
  collaborationRemovedByTeam: [COLLABORATION, ...COLLABORATION_OWNER],
  collaborationCancelledByTeam: [COLLABORATION, ...COLLABORATION_OWNER],
  collaborationFileReplaced: [COLLABORATION],
  collaborationAudienceChanged: [COLLABORATION],
  collaborationTakenDown: [COLLABORATION],
  blurPictureShown: BLURRED_PICTURE,
  blurPictureKept: BLURRED_PICTURE,
  blurPictureBlurred: BLURRED_PICTURE,
  blurPictureBlurredAsk: BLURRED_PICTURE,
  blurVideoShown: ['/studio/video/:x/edit'],
  blurVideoPartly: ['/studio/video/:x/edit'],
  blurVideoKept: ['/studio/video/:x/edit'],
  blurVideoBlurred: ['/studio/video/:x/edit'],
};

/** The Admin app's own alerts carry admin paths. */
const STAFF_LINKS = [...Object.values(STAFF_ALERT_PATHS), '/moderation/review/:x'];

// --- Pages -----------------------------------------------------------------

const segmentsOf = (link: string) => link.split('?')[0]!.split('/').filter(Boolean);

/**
 * Whether a page file answers the path. `:x` stands for an id, so only a dynamic segment takes it. A catch-all
 * is not a page: Studio's answers what has no page of its own, mostly with "not found".
 */
function pageExists(dir: string, segments: string[]): boolean {
  if (!fs.existsSync(dir)) return false;
  const names = fs.readdirSync(dir);
  // (group) folders are not in the address
  if (names.some((name) => /^\(.+\)$/.test(name) && pageExists(path.join(dir, name), segments))) return true;
  const [first, ...rest] = segments;
  if (first === undefined) return names.includes('page.tsx');
  const next = first === ':x' ? names.filter((name) => /^\[[^.\]]+\]$/.test(name)) : names.filter((name) => name === first);
  if (next.some((name) => pageExists(path.join(dir, name), rest))) return true;
  // The one page with the action in a dynamic segment takes two words (studio/video/[videoId]/[action])
  return dir.endsWith('[videoId]') && names.includes('[action]') && rest.length === 0 && ['edit', 'analytics'].includes(first);
}

/** Where next.config.ts sends the path, or the path itself. */
function redirected(segments: string[]): string[] {
  for (const { source, destination } of STUDIO_REDIRECTS) {
    const from = segmentsOf(source).slice(1);
    if (from.length !== segments.length || !from.every((s, i) => (s.startsWith(':') ? segments[i] === ':x' : s === segments[i]))) continue;
    return segmentsOf(destination).slice(1).map((s) => (s.startsWith(':') ? ':x' : s));
  }
  return segments;
}

function opens(link: string): boolean {
  const admin = adminReviewUrl(link.replaceAll(':x', 'x1'), 'videos.alummahnow.net');
  if (admin) return pageExists(ADMIN, segmentsOf(new URL(admin).pathname).map((s) => (s === 'x1' ? ':x' : s)));
  return pageExists(SITE, redirected(segmentsOf(link)));
}

// --- The servers' source ---------------------------------------------------

interface Sent {
  at: string;
  keys: string[];
  links: string[];
}

/** Every actionUrl in the source: the links it can be, and the notificationKeys named beside it. */
function readSource(): { sent: Sent[]; unread: string[] } {
  const files: ts.SourceFile[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(file);
      } else if (/\.ts$/.test(entry.name) && !/\.(d|test|spec)\.ts$/.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        files.push(ts.createSourceFile(path.relative(ROOT, file), text, ts.ScriptTarget.Latest, true));
      }
    }
  };
  SOURCES.forEach((dir) => walk(path.join(ROOT, dir)));

  // Names a link can come from: a constant, or a function that returns one
  const named = new Map<string, ts.Node[]>();
  const define = (name: string, value: ts.Node | undefined) => value && named.set(name, [...(named.get(name) ?? []), value]);
  const returned = (body: ts.Node | undefined): ts.Node[] => {
    if (!body) return [];
    if (!ts.isBlock(body)) return [body];
    const out: ts.Node[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      else if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
    };
    ts.forEachChild(body, visit);
    return out;
  };
  for (const file of files) {
    if (!/actionUrl|_URL|PATHS|Url/.test(file.text)) continue;
    const visit = (n: ts.Node) => {
      if (ts.isFunctionDeclaration(n) && n.name) returned(n.body).forEach((r) => define(n.name!.text, r));
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        if (ts.isArrowFunction(n.initializer)) returned(n.initializer.body).forEach((r) => define((n.name as ts.Identifier).text, r));
        else define(n.name.text, n.initializer);
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }

  /** The strings an expression can be, `:x` for each value put in; null when it can't be read. */
  const strings = (n: ts.Node, depth = 0): string[] | null => {
    if (depth > 5) return null;
    if (ts.isStringLiteralLike(n)) return [n.text];
    if (ts.isTemplateExpression(n)) return [n.head.text + n.templateSpans.map((s) => `:x${s.literal.text}`).join('')];
    if (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n)) return strings(n.expression, depth);
    if (ts.isConditionalExpression(n)) {
      const [yes, no] = [strings(n.whenTrue, depth), strings(n.whenFalse, depth)];
      return yes && no ? [...yes, ...no] : null;
    }
    // One of a table of links (`STAFF_ALERT_PATHS[kind]`)
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const tables = (named.get(n.expression.text) ?? []).filter(ts.isObjectLiteralExpression);
      const all = tables.flatMap((t) => t.properties.map((p) => (ts.isPropertyAssignment(p) ? strings(p.initializer, depth + 1) : null)));
      return all.length > 0 && all.every((v) => v !== null) ? all.flatMap((v) => v ?? []) : null;
    }
    const name = ts.isIdentifier(n) ? n.text : ts.isCallExpression(n) && ts.isIdentifier(n.expression) ? n.expression.text : null;
    const values = name ? named.get(name) : undefined;
    if (!values) return null;
    const all = values.map((v) => strings(v, depth + 1));
    return all.every((v) => v !== null) ? all.flatMap((v) => v ?? []) : null;
  };

  const sent: Sent[] = [];
  const unread: string[] = [];
  for (const file of files) {
    if (!file.text.includes('actionUrl')) continue;
    const visit = (n: ts.Node) => {
      if (ts.isObjectLiteralExpression(n)) {
        const value = (name: string): ts.Node | undefined => {
          for (const p of n.properties) {
            if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer;
            if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
          }
          return undefined;
        };
        const link = value('actionUrl');
        const at = `${file.fileName}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
        // A payload passed on (`payload.actionUrl`, a database row) was read where it was made
        const passedOn = link && (/\b(actionUrl|action_url)\b/.test(link.getText()) && !ts.isIdentifier(link));
        if (link && !passedOn) {
          const links = strings(link);
          if (links) sent.push({ at, links, keys: (value('notificationKey') && strings(value('notificationKey')!)) || [] });
          else unread.push(`${at}: ${link.getText()}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }
  return { sent, unread };
}

const { sent, unread } = readSource();

describe('what a notification opens', () => {
  it('has a link for every notificationKey', () => {
    expect(Object.keys(LINKS).sort()).toEqual([...NOTIFICATION_KEYS].sort());
    expect(Object.entries(LINKS).filter(([, links]) => links.length === 0)).toEqual([]);
  });

  it.each(Object.entries(LINKS).flatMap(([key, links]) => links.map((link) => [key, link])))('%s: %s is a page', (_key, link) => {
    expect(opens(link)).toBe(true);
  });

  it.each(STAFF_LINKS)('the Admin app’s %s is a page of the admin site', (link) => {
    expect(pageExists(ADMIN, segmentsOf(link))).toBe(true);
  });

  it('knows a page from none', () => {
    for (const link of ['/channel/:x', '/channel/:x/community']) expect(opens(link)).toBe(true); // stored before 2026-12-27
    for (const link of ['/channel', '/moderation/review', '/moderation/reports/:x', '/studio/:x/nothing', '/studio/video/:x/nothing', '/post', '/video/:x/nothing']) {
      expect([link, opens(link)]).toEqual([link, false]);
    }
  });

  it('is what the servers send', () => {
    // A link that can't be read here can't be checked: write it as a string, or as a function or constant with one
    expect(unread).toEqual([]);
    const listed = new Set([...Object.values(LINKS).flat(), ...STAFF_LINKS]);
    expect(sent.flatMap((s) => s.links.filter((link) => !listed.has(link)).map((link) => `${s.at}: ${link}`))).toEqual([]);
    // One call can send either of two keys (upload ready or failed): each link belongs to one of them, each key has one
    const listedFor = (key: string, link: string) => LINKS[key as keyof typeof LINKS]?.includes(link) ?? false;
    const wrongKey = sent
      .filter((s) => s.keys.length > 0)
      .filter((s) => !s.links.every((link) => s.keys.some((key) => listedFor(key, link))) || !s.keys.every((key) => s.links.some((link) => listedFor(key, link))))
      .map((s) => `${s.at}: ${s.keys.join(' or ')} with ${s.links.join(' or ')}`);
    expect(wrongKey).toEqual([]);
    // Nothing listed that is no longer sent
    const found = new Set(sent.flatMap((s) => s.links));
    expect([...new Set(Object.values(LINKS).flat())].filter((link) => !found.has(link))).toEqual([]);
  });
});
