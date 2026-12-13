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

export function parseReleaseFeed(repo: ReleaseRepo, xml: string): ReleaseSource[] {
  if (!/<feed(?:\s|>)/.test(xml)) throw new Error('GitHub did not return an Atom feed');
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].flatMap(([, entry]) => {
    const tag = unescape(entry.match(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/)?.[1] ?? '');
    const updated = entry.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? '';
    if (!releaseTag.test(tag) || tag === 'update-keys' || !Number.isFinite(Date.parse(updated))) return [];
    return [{ repo, tag, publishedAt: updated, body: flattenHtml(unescape(entry.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] ?? '')).slice(0, 80_000) }];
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

export async function releaseFetch(url: string) {
  return fetch(url, { headers: { 'User-Agent': 'AlUmmahNow-release-notes' }, signal: AbortSignal.timeout(12_000) });
}

export async function releaseText(url: string, max = 1_000_000): Promise<string | null> {
  const response = await releaseFetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw new Error('GitHub response exceeds the size limit');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel();
  }
}
