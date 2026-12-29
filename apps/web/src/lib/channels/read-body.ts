/** The page was left or the caller gave up: not a failure, so it is thrown on and never reported. */
export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error as { name?: string } | null)?.name === 'AbortError';
}

/** The answer's JSON, null when it can't be read. An abort while the body is still arriving is thrown on. */
export async function readBody<T>(response: Response, signal?: AbortSignal): Promise<T | null> {
  try {
    return (await response.json()) as T | null;
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    return null;
  }
}
