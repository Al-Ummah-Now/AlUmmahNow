/**
 * Stored image URLs as they should be loaded: empty/whitespace means none, and a doubled slash after
 * the host (old and imported uploads saved `host//key`) is collapsed so it matches the canonical URL.
 * Shared by the pages (components/media/ProfileImages) and the server (the channel share card).
 */
export function normalizeImageUrl(url: string | null | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^(https?:\/\/[^/]+)\/{2,}/i, '$1/');
}
