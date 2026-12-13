import { APP_RELEASE_REPOS } from '@al-ummah/shared-types';
import { z } from 'zod';

export const releaseRepos = ['AlUmmahNow', ...APP_RELEASE_REPOS] as const;
export type ReleaseRepo = typeof releaseRepos[number];
export const github = (repo: ReleaseRepo) => `https://github.com/Al-Ummah-Now/${repo}`;
export const releaseTag = /^[\w][\w.+-]{0,99}$/;
export const releaseStatus = z.enum(['live', 'rolled-back', 'superseded']);
export const bilingual = z.object({ en: z.string().trim().min(1).max(2_000), ar: z.string().trim().min(1).max(2_000).regex(/[\u0600-\u06ff]/).regex(/^[^A-Za-z0-9·]*$/) });
export const highlights = z.array(bilingual.extend({ kind: z.enum(['new', 'improved', 'fixed', 'security']) })).max(500);
const technical = z.object({ pr: z.number().int().positive(), title: z.string(), url: z.string().url(), area: z.string() });
const deployed = z.object({ app: z.string(), worker: z.string(), version: z.string() });
const product = z.object({ product: z.string(), summary: bilingual, highlights, technical: z.array(technical), migrations: z.array(z.string()), deployed: z.array(deployed) });
export const releaseAsset = z.object({
  schema: z.literal(1), repo: z.literal('AlUmmahNow'), tag: z.string(), publishedAt: z.string().datetime({ offset: true }),
  previousTag: z.string().nullable(), compareUrl: z.string().url(),
  status: releaseStatus.optional(), rollbackUrl: z.string().url().optional(), rollbackReason: z.string().trim().max(500).optional(), products: z.array(product),
});
export type ReleaseProduct = z.infer<typeof product>;
export interface ReleaseSource {
  repo: ReleaseRepo;
  tag: string;
  publishedAt: string;
  body: string;
  previousTag?: string;
  backfill?: boolean;
  published?: boolean;
  prerelease?: boolean;
}

function unescape(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name: string) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
  })[name] ?? '');
}

/** Removes every tag, repeating until none is left, so a tag split by another one (`<scr<b>ipt>`) can't survive. */
function stripTags(text: string) {
  let previous: string;
  let current = text;
  do {
    previous = current;
    current = current.replace(/<[^<>]*>/g, '');
  } while (current !== previous);
  return current.replace(/[<>]/g, '');
}

function flattenHtml(html: string) {
  const text = html.replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 $1')
    .replace(/<\/(?:p|li|h[1-6]|div|summary)>|<br\s*\/?>/gi, '\n');
  return unescape(stripTags(text)).trim();
}

/** Releases in one page of a repository's feed */
const FEED_PAGE = 10;
const feedTags = (xml: string) => [...xml.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g)].map(([, tag]) => unescape(tag));

export function parseReleaseFeed(repo: ReleaseRepo, xml: string): ReleaseSource[] {
  if (!/<feed(?:\s|>)/.test(xml)) throw new Error('GitHub did not return an Atom feed');
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].flatMap(([, entry]) => {
    const tag = unescape(entry.match(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/)?.[1] ?? '');
    const updated = entry.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? '';
    if (!releaseTag.test(tag) || tag === 'update-keys' || !Number.isFinite(Date.parse(updated))) return [];
    return [{ repo, tag, publishedAt: updated, body: flattenHtml(unescape(entry.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] ?? '')).slice(0, 80_000),
      // The feed has no prerelease flag; a semver suffix (v0.1.0-preview.3) says the same
      ...(/\d-[a-z]/i.test(tag) && { prerelease: true }) }];
  }).map((entry, index, entries) => ({ ...entry, previousTag: entries[index + 1]?.tag }));
}

export function releasePulls(repo: ReleaseRepo, body: string, fromCompare = false): z.infer<typeof technical>[] {
  const base = `${github(repo)}/pull/`;
  const found = new Map<number, z.infer<typeof technical>>();
  for (const line of body.split('\n')) {
    if (fromCompare && !line.startsWith('Subject: ')) continue;
    const pr = Number(line.includes(base) ? line.split(base)[1]?.match(/^\d+/)?.[0] : fromCompare ? line.match(/\(#(\d+)\)\s*$/)?.[1] : undefined);
    if (!Number.isSafeInteger(pr) || pr < 1 || found.has(pr)) continue;
    const title = line.replace(/^Subject: \[PATCH[^\]]*\]\s*|^\s*[-*]\s*/g, '').split(base)[0].replace(/\s+by @\S+ in\s*$/, '').replace(/\s*\(#\d+\)\s*$/, '').trim();
    found.set(pr, { pr, title: /\bsecurity\b/i.test(title) ? 'Security fix' : title || `PR #${pr}`, url: base + pr, area: repo });
  }
  return [...found.values()];
}

/** GitHub refused an anonymous request (403 or 429). These repositories are public, so it is always a limit. */
export class GitHubLimitError extends Error {
  /** `retryAfter`: seconds until GitHub accepts requests again, when it said so */
  constructor(status: number, readonly retryAfter: number | null) {
    super(`GitHub returned HTTP ${status}`);
    this.name = 'GitHubLimitError';
  }
}

function retryAfterSeconds(headers: Headers): number | null {
  const after = headers.get('retry-after');
  const reset = headers.get('x-ratelimit-remaining') === '0' ? Number(headers.get('x-ratelimit-reset')) : 0;
  const seconds = after ? (/^\d+$/.test(after) ? Number(after) : (Date.parse(after) - Date.now()) / 1000) : reset ? reset - Date.now() / 1000 : NaN;
  return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : null;
}

/**
 * Anonymous, and only ever to github.com: the REST API allows 60 anonymous requests an hour per IP address, and a
 * Worker shares its address with other Cloudflare customers, so that quota can be gone before our first request.
 */
export async function releaseFetch(url: string, { timeoutMs = 12_000, ...init }: RequestInit & { timeoutMs?: number } = {}) {
  const response = await fetch(url, { ...init, headers: { 'User-Agent': 'AlUmmahNow-release-notes' }, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 403 || response.status === 429) {
    await response.body?.cancel();
    throw new GitHubLimitError(response.status, retryAfterSeconds(response.headers));
  }
  return response;
}

/** The body as text chunks, each with the bytes read so far. */
async function* textChunks(response: Response): AsyncGenerator<[text: string, bytes: number]> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      yield [decoder.decode(value, { stream: true }), bytes];
    }
    yield [decoder.decode(), bytes];
  } finally {
    await reader.cancel();
  }
}

export async function releaseText(url: string, max = 1_000_000): Promise<string | null> {
  const response = await releaseFetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  let text = '';
  for await (const [chunk, bytes] of textChunks(response)) {
    if (bytes > max) throw new Error('GitHub response exceeds the size limit');
    text += chunk;
  }
  return text;
}

/**
 * The `Subject:` lines of a compare patch. A patch carries every changed file, so one release can be well over
 * 100 MB: it is read as a stream that keeps only the subjects, and reading stops after `max` bytes.
 */
export async function releaseSubjects(url: string, max = 50_000_000): Promise<string> {
  const response = await releaseFetch(url, { timeoutMs: 60_000 });
  if (response.status === 404) return '';
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const subjects: string[] = [];
  let rest = '';
  let inSubject = false;
  const read = (line: string) => {
    // A long subject continues on the next line, after a space
    if (inSubject && line.startsWith(' ')) subjects[subjects.length - 1] += line;
    else if ((inSubject = line.startsWith('Subject: '))) subjects.push(line);
  };
  for await (const [chunk, bytes] of textChunks(response)) {
    const lines = (rest + chunk).split('\n');
    // Only the start of a line matters: a minified file can be one line of many megabytes
    rest = lines.pop()!.slice(0, 1_000);
    lines.forEach(read);
    if (bytes > max) return subjects.join('\n');
  }
  read(rest);
  return subjects.join('\n');
}

/** Whether a release has this file. GitHub redirects to the file when it does, and the file itself isn't read. */
export async function releaseHasFile(repo: ReleaseRepo, tag: string, file: string): Promise<boolean> {
  const response = await releaseFetch(`${github(repo)}/releases/download/${encodeURIComponent(tag)}/${file}`, { method: 'HEAD', redirect: 'manual' });
  if (response.status === 404) return false;
  if (response.status >= 400) throw new Error(`GitHub returned HTTP ${response.status}`);
  return true;
}

export interface ReleasePage {
  releases: ReleaseSource[];
  /** Every tag on the page, also the ones that are not app releases */
  tags: string[];
  /** Full: older releases may follow */
  full: boolean;
}

/** One page of a repository's releases feed, newest first: the newest releases, or the ones older than `after`. */
export async function releasePage(repo: ReleaseRepo, after?: string): Promise<ReleasePage> {
  const xml = await releaseText(`${github(repo)}/releases.atom${after ? `?after=${encodeURIComponent(after)}` : ''}`);
  if (xml === null) return { releases: [], tags: [], full: false };
  const tags = feedTags(xml);
  return { releases: parseReleaseFeed(repo, xml), tags, full: tags.length >= FEED_PAGE };
}
