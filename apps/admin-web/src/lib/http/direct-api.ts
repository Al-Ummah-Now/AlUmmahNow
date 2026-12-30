/** worker.ts is the web app's, line for line. Only the website reads the API directly (apps/web/src/lib/http/direct-api.ts); here nothing changes. */
export function runWithDirectApi<T>(_request: Request, _env: unknown, run: () => T): T {
  return run();
}
