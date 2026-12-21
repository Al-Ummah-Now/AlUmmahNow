import { logger } from '@/lib/logger';

/** One card's data: null when it could not be read (logged), so the tab's other cards still show. */
export async function readOr<T>(what: string, read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    logger.error(`[platform-settings] Could not load ${what}`, { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
