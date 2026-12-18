/**
 * Server-rendered first data (wiki AUN-SEO, phase 4): pages read the first page of their list on the
 * server so the HTML (no JavaScript) carries the titles, links and thumbnails, and the client starts
 * from it instead of fetching it again. A slow or failing API never holds the page back: past the
 * budget, or on any error, the page renders as before and the client loads the data itself.
 */

/** How long a page waits for its first data before rendering without it */
export const FIRST_DATA_BUDGET_MS = 1200;

/**
 * Keeps a load the page stopped waiting for running until it ends. A Worker cancels the subrequests
 * still open when its response is done, so the API answering a load past the budget found its caller
 * gone and logged "Network connection lost." (production 2026-12-14/15: GET /api/discovery/home and
 * /api/discovery/featured from the home page, whose loads ran past the budget on cold isolates).
 */
async function keepAlive(pending: Promise<unknown>): Promise<void> {
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const { ctx } = await getCloudflareContext({ async: true });
    ctx.waitUntil(pending);
  } catch {
    // next dev and tests: no Worker context, and nothing cancels the load
  }
}

/** The value of `load`, or undefined when it fails or takes longer than `budgetMs`. */
export async function withinBudget<T>(
  load: () => Promise<T | null | undefined>,
  budgetMs = FIRST_DATA_BUDGET_MS,
  keep: (pending: Promise<unknown>) => Promise<void> = keepAlive,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(undefined);
    }, budgetMs);
  });
  const loading = Promise.resolve().then(load).then((v) => v ?? undefined, () => undefined);
  try {
    const value = await Promise.race([loading, timeout]);
    // Rendered without it: the load still ends on its own, not cut off with the response
    if (late) await keep(loading);
    return value;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
