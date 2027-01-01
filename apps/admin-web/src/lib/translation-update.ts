import { isHelpCodePath, type AppTranslations } from '@al-ummah/shared-types';

export interface FlatEntry {
  /** Path inside the section, e.g. ["tabs", "home"]; a list entry has its place, e.g. ["points", "0"]. */
  path: string[];
  /** Display key, e.g. "tabs.home". */
  key: string;
  value: string;
  /** Whether the text is inside a list: a save sends that list whole. */
  inList: boolean;
}

/**
 * Sections can contain nested groups (e.g. channel.tabs.*) and lists (e.g. the
 * community guidelines' points). Flatten them so every text is editable on its
 * own row; editing a group or a list as a whole would turn it into one text and
 * corrupt the stored data. Codes inside a list (a Help block's type) are not text.
 */
export function flattenSection(node: unknown, prefix: string[] = [], listAt = -1): FlatEntry[] {
  if (!node || typeof node !== 'object') return [];
  const from = listAt < 0 && Array.isArray(node) ? prefix.length : listAt;
  return Object.entries(node).flatMap(([k, v]): FlatEntry[] => {
    const path = [...prefix, k];
    if (v && typeof v === 'object') return flattenSection(v, path, from);
    if (from >= 0 && isHelpCodePath(path.slice(from))) return [];
    return [{ path, key: path.join('.'), value: v == null ? '' : String(v), inList: from >= 0 }];
  });
}

/**
 * One merge update holding every changed string of a section. A list is replaced
 * as a whole by the server, so a change inside one carries all of the list's
 * entries as they are in `current`, the section in effect now.
 */
export function buildNestedUpdate(section: string, changes: { path: string[]; value: string }[], current?: unknown): Partial<AppTranslations> {
  const root: Record<string, unknown> = {};
  for (const { path, value } of changes) {
    let node = root;
    let now = current as Record<string, unknown> | undefined;
    for (const segment of path.slice(0, -1)) {
      now = now?.[segment] as Record<string, unknown> | undefined;
      node = (node[segment] ??= Array.isArray(now) ? structuredClone(now) : {}) as Record<string, unknown>;
    }
    node[path[path.length - 1]!] = value;
  }
  return { [section]: root } as Partial<AppTranslations>;
}
