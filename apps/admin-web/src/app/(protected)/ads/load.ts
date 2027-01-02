import { logger } from '@/lib/logger';

/** What a page needs, or null when it could not be read (logged; the page says so). */
export async function loaded<T>(what: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    logger.error('[ads] Failed to load', { what, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
