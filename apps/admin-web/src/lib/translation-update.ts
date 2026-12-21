import type { AppTranslations } from '@al-ummah/shared-types';

/** One merge update holding every changed string of a section. */
export function buildNestedUpdate(section: string, changes: { path: string[]; value: string }[]): Partial<AppTranslations> {
  const root: Record<string, unknown> = {};
  for (const { path, value } of changes) {
    let node = root;
    for (const segment of path.slice(0, -1)) node = (node[segment] ??= {}) as Record<string, unknown>;
    node[path[path.length - 1]!] = value;
  }
  return { [section]: root } as Partial<AppTranslations>;
}
