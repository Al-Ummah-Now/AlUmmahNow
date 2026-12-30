/**
 * Where the databases really run, for the admin's Status page. Cloudflare names a region for a
 * database, but only the answer of a read says which data centre it came from (docs/operations/page-speed.md).
 */
export const LOCATED_DATABASES = ['search', 'notifications', 'accounts', 'reports', 'costs', 'status'] as const;

export interface DatabaseLocation {
  name: (typeof LOCATED_DATABASES)[number];
  /** The data centre that answered, by the code of the nearest airport ("DFW"); null when unknown */
  colo: string | null;
  /** Cloudflare's label for the area ("WNAM"); null when unknown */
  region: string | null;
}

/** How long one read may take before the place counts as unknown. */
export const DATABASE_LOCATION_TIMEOUT_MS = 3_000;

const code = (value: unknown): string | null => (typeof value === 'string' && /^[A-Z]{2,5}$/.test(value) ? value : null);

/** One trivial read; never throws. */
export async function readDatabaseLocation(
  name: DatabaseLocation['name'],
  db: { prepare(sql: string): { all(): Promise<{ meta?: object }> } } | undefined,
  timeoutMs: number = DATABASE_LOCATION_TIMEOUT_MS,
): Promise<DatabaseLocation> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const meta = (await Promise.race([db?.prepare('SELECT 1').all(), late]))?.meta as { served_by_colo?: unknown; served_by_region?: unknown } | undefined;
    return { name, colo: code(meta?.served_by_colo), region: code(meta?.served_by_region) };
  } catch {
    return { name, colo: null, region: null };
  } finally {
    clearTimeout(timer);
  }
}
