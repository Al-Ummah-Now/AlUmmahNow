/** A client id as people read it: a link-shaped id (CIMD) by its host and path, others as they are. */
export function appLabel(clientId: string): { name: string; detail: string | null } {
  if (!/^https:\/\//.test(clientId)) return { name: clientId, detail: null };
  try {
    const url = new URL(clientId);
    return { name: url.hostname, detail: url.pathname };
  } catch {
    return { name: clientId, detail: null };
  }
}
