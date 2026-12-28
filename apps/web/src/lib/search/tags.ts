/** The tags on some videos, most used first (the tags a bulk edit can remove). */

import { normalizeSearchText } from '@al-ummah/shared-types';

/** Known tags by how often they are used, one spelling per normalised form. */
export function collectTags(items: ReadonlyArray<{ tags?: ReadonlyArray<string> | null }>): string[] {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const item of items) {
    for (const raw of item.tags ?? []) {
      const tag = typeof raw === 'string' ? raw.trim() : '';
      const key = normalizeSearchText(tag);
      if (!key) continue;
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { tag, count: 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).map((e) => e.tag);
}
