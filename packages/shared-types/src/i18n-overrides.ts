/**
 * Translation store overrides (#982).
 *
 * An environment's translation store (global_settings R2
 * `translations/{en,ar}.json`) holds a full copy of the strings, but only the
 * keys an admin edited are meant to win over the repo's static translations.
 * Each stored locale file lists those keys in `overrides` (dotted leaf paths,
 * e.g. `a11y.goToHomePage`). Every other key comes from the repo, so a string
 * changed in the repo reaches every environment on its next deploy.
 *
 * A file without `overrides` predates the list ("legacy"): every key whose
 * stored value differs from the repo counts as an override, which is how the
 * store behaved before the list existed.
 *
 * A value must keep the kind of the built-in one (text, or a list with entries
 * like the built-in list's): pages read a list with `.map`, so text stored in
 * its place would break them. A save of another kind is refused, and a stored
 * one is ignored.
 */

type Tree = Record<string, unknown>;

function isTree(value: unknown): value is Tree {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Leaf paths (`section.key`) to values. Arrays are leaves. */
export function flattenTranslations(tree: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (!isTree(tree)) return out;
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isTree(value)) flattenTranslations(value, path, out);
    else out[path] = value;
  }
  return out;
}

const MISSING = Symbol('missing');

function getPath(tree: unknown, path: string): unknown {
  let node: unknown = tree;
  for (const segment of path.split('.')) {
    if (!isTree(node) || !Object.prototype.hasOwnProperty.call(node, segment)) return MISSING;
    node = node[segment];
  }
  return node;
}

function setPath(tree: Tree, path: string, value: unknown): void {
  const segments = path.split('.');
  let node = tree;
  for (const segment of segments.slice(0, -1)) {
    if (!isTree(node[segment])) node[segment] = {};
    // Copy on write: the defaults passed in are shared module objects
    node[segment] = { ...(node[segment] as Tree) };
    node = node[segment] as Tree;
  }
  node[segments[segments.length - 1]] = value;
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

const kindOf = (value: unknown): string => (Array.isArray(value) ? 'list' : value === null ? 'null' : typeof value);

/**
 * Whether a value has the shape of one of the samples. A list may have any
 * length, but each entry must look like a built-in entry (text when the
 * built-in list is empty). An object needs every key its samples all have;
 * samples of the same `type` (a Help block) are compared with each other.
 */
function looksLike(samples: readonly unknown[], value: unknown): boolean {
  const same = samples.filter((sample) => kindOf(sample) === kindOf(value));
  if (!same.length) return false;
  if (Array.isArray(value)) {
    const entries = (same as unknown[][]).flat();
    return value.every((entry) => looksLike(entries.length ? entries : [''], entry));
  }
  if (!isTree(value)) return true;
  const sameType = (same as Tree[]).filter((sample) => sample.type === value.type);
  const peers = sameType.length ? sameType : (same as Tree[]);
  return [...new Set([...peers.flatMap((peer) => Object.keys(peer)), ...Object.keys(value)])].every((key) => {
    const having = peers.filter((peer) => peer[key] !== undefined);
    if (value[key] === undefined) return having.length < peers.length;
    return !having.length || looksLike(having.map((peer) => peer[key]), value[key]);
  });
}

/** Whether a value may stand in the built-in value's place: text for text, a list of like entries for a list. */
export function sameTranslationKind(builtIn: unknown, value: unknown): boolean {
  return looksLike([builtIn], value);
}

/** Whether the stored value at a path may be shown. A path the repo does not have has nothing to compare with. */
function fitsDefaults(defaults: unknown, path: string, value: unknown): boolean {
  let node = defaults;
  for (const segment of path.split('.')) {
    if (!isTree(node)) return false;
    if (!Object.prototype.hasOwnProperty.call(node, segment)) return true;
    node = node[segment];
  }
  return sameTranslationKind(node, value);
}

/** The override list without the keys whose stored value is of another kind than the built-in one. */
export function usableOverrides(defaults: unknown, stored: unknown, overrides: readonly string[]): string[] {
  return overrides.filter((path) => {
    const value = getPath(stored, path);
    return value === MISSING || fitsDefaults(defaults, path, value);
  });
}

/** Stored translations with each value of another kind than the built-in one replaced by the built-in one. */
export function withBuiltInKinds<T>(defaults: unknown, stored: T): T {
  if (!isTree(stored) || !isTree(defaults)) return stored;
  return Object.fromEntries(
    Object.entries(stored).map(([key, value]) => {
      if (!Object.prototype.hasOwnProperty.call(defaults, key)) return [key, value];
      const builtIn = defaults[key];
      if (isTree(builtIn) && isTree(value)) return [key, withBuiltInKinds(builtIn, value)];
      return [key, sameTranslationKind(builtIn, value) ? value : builtIn];
    }),
  ) as T;
}

/** What is wrong with a partial tree an admin wants to save, one line per value of another kind (empty = fine). */
export function translationKindProblems(defaults: unknown, written: unknown, prefix = ''): string[] {
  if (!isTree(written)) return [];
  return Object.entries(written).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    const known = isTree(defaults) && Object.prototype.hasOwnProperty.call(defaults, key);
    const builtIn = known ? (defaults as Tree)[key] : undefined;
    if (isTree(value) && (!known || isTree(builtIn))) return translationKindProblems(builtIn, value, path);
    if (!known) return sameTranslationKind('', value) || sameTranslationKind([], value) ? [] : [`${path} must be text or a list of texts`];
    if (!isTree(builtIn) && sameTranslationKind(builtIn, value)) return [];
    return [`${path} must be ${isTree(builtIn) ? 'a group of texts' : Array.isArray(builtIn) ? 'a list with entries like the built-in ones' : 'text'}`];
  });
}

/** The stored file's override list, or null for a legacy file without one. */
export function storedOverrides(data: unknown): string[] | null {
  const overrides = isTree(data) ? data.overrides : undefined;
  return Array.isArray(overrides) ? overrides.filter((p): p is string => typeof p === 'string') : null;
}

/** Leaf paths whose stored value differs from the defaults (including keys the defaults lack). */
export function differingTranslationPaths(defaults: unknown, stored: unknown): string[] {
  const repo = flattenTranslations(defaults);
  return Object.entries(flattenTranslations(stored))
    .filter(([path, value]) => !Object.prototype.hasOwnProperty.call(repo, path) || !sameValue(value, repo[path]))
    .map(([path]) => path);
}

/**
 * The override list of a stored file: its `overrides`, or for a legacy file
 * every key that differs from the defaults.
 */
export function effectiveOverrides(defaults: unknown, data: unknown): string[] {
  return storedOverrides(data) ?? differingTranslationPaths(defaults, isTree(data) ? data.translations : undefined);
}

/**
 * The translations users see: the defaults (the repo's static translations),
 * with each override key taken from the stored translations. Override keys
 * the stored copy lacks, or holds as another kind of value, keep the default.
 */
export function applyTranslationOverrides<T>(defaults: T, stored: unknown, overrides: readonly string[]): T {
  const result = { ...(defaults as unknown as Tree) };
  for (const path of overrides) {
    const value = getPath(stored, path);
    if (value !== MISSING && !isTree(value) && fitsDefaults(defaults, path, value)) setPath(result, path, value);
  }
  return result as unknown as T;
}

/**
 * The override list after an admin saves `written` (a partial tree): each
 * written key joins the list, unless its new value equals the default, which
 * puts the key back under the repo's control.
 */
export function nextTranslationOverrides(previous: readonly string[], written: unknown, defaults: unknown): string[] {
  const repo = flattenTranslations(defaults);
  const next = new Set(previous);
  for (const [path, value] of Object.entries(flattenTranslations(written))) {
    if (Object.prototype.hasOwnProperty.call(repo, path) && sameValue(value, repo[path])) next.delete(path);
    else next.add(path);
  }
  return [...next].sort();
}
