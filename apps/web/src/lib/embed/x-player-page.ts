import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { loadPublicVideo } from './content';
import { isValidContentId } from './params';
import { originFromHost } from './request-origin';
import { isXPlayerQuery } from './snippets';
import { buildXPlayerMetadata } from './watch-metadata';

/**
 * The watch and Shorts pages' own metadata: on the `?card=player` variant ("Share to X"), the X
 * player card replaces the layout's large image card; every other URL adds nothing.
 */
export async function xPlayerPageMetadata(
  params: Promise<{ id: string; locale: string }>,
  searchParams: Promise<Record<string, string | string[] | undefined>>,
): Promise<Metadata> {
  const [{ id, locale }, query] = await Promise.all([params, searchParams]);
  if (!isXPlayerQuery(query) || !isValidContentId(id)) return {};
  const host = (await headers()).get('host');
  if (!host) return {};
  return buildXPlayerMetadata(await loadPublicVideo(id), locale, originFromHost(host));
}
