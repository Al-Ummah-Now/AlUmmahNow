import type { HelpPanelResult } from '../api/help';

export async function readPanelResult(cache: Map<string, HelpPanelResult>, key: string, load: () => Promise<HelpPanelResult>) {
  const cached = cache.get(key);
  if (cached) return cached;
  const result = await load();
  if (result.state !== 'unavailable') cache.set(key, result);
  return result;
}
