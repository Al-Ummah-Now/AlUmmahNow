import { logger } from '@/lib/logger';

/** Each section owns its load failure so the rest of the page can still render. */
export async function loadErrorsSection<T>(section: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return (await read()) ?? null;
  } catch (error) {
    logger.error('[errors] Section could not load', { section, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
