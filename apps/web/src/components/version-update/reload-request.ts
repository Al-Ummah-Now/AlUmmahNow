// A response can reveal a newer API before the frontend build changes.
let requested = false;
const listeners = new Set<() => void>();

export function requestVersionReload(): void {
  if (requested) return;
  requested = true;
  for (const listener of listeners) listener();
}

export function subscribeToVersionReload(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const versionReloadRequested = () => requested;
export const serverVersionReloadRequested = () => false;
