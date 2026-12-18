/**
 * What the browser itself was doing when a test failed, attached to the failed attempt (Chromium only).
 *
 * The Playwright trace (retain-on-failure) shows the actions, DOM snapshots, screencast and console,
 * but not why a page stops answering input. SOCIAL-01 (#2582) failed on a click that hung in
 * "performing click action" for 15 s: the screencast kept showing the page at scroll 0 although the
 * DOM had scrolled to 728 px, so the renderer had stopped putting new main frames on screen, and
 * Chromium holds the mouse move that starts a click until the next main frame. The trace cannot say
 * whether the main thread, the compositor, raster or the GPU process was stuck. These can, taken
 * while the failed page is still in that state:
 *
 * - `browser-frames.json`: whether the main thread answers (a page evaluate), how long until the
 *   next requestAnimationFrame (a main frame), how long a CDP screenshot takes (a new compositor
 *   frame), the scroll position the page reports, and Chrome's own counters
 *   (Performance.getMetrics: task, layout, style and script time, node and listener counts, heap).
 * - `chromium-trace.json`: a few seconds of Chromium tracing (open in chrome://tracing or
 *   ui.perfetto.dev): compositor scheduler, raster, GPU, input and main-thread tasks, with frame
 *   screenshots, showing which stage holds the frame.
 *
 * Every probe has its own short time limit, and any error becomes part of the report instead of
 * failing the teardown, so a dead page still yields what could be read.
 */
import type { Browser, Page, TestInfo } from '@playwright/test';

const PROBE_MS = 3000;
const TRACE_MS = 3000;
const TRACE_CATEGORIES = [
  'cc',
  'viz',
  'gpu',
  'input',
  'benchmark',
  'toplevel',
  'blink',
  'renderer.scheduler',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.screenshot',
  'disabled-by-default-cc.debug.scheduler',
  'disabled-by-default-cc.debug.scheduler.frames',
];

/** A promise's value and how long it took, or its error, never longer than `ms`. */
async function timed<T>(ms: number, run: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  try {
    const value = await Promise.race([run(), limit]);
    return { ms: Date.now() - start, value };
  } catch (error) {
    return { ms: Date.now() - start, error: error instanceof Error ? error.message.split('\n')[0] : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function collectBrowserDiagnostics(browser: Browser, page: Page, testInfo: TestInfo): Promise<void> {
  if (browser.browserType().name() !== 'chromium' || page.isClosed()) return;

  // Chromium tracing runs while the probes below ask for frames, so the trace shows them waiting
  const tracing = await timed(PROBE_MS, () => browser.startTracing(page, { screenshots: true, categories: TRACE_CATEGORIES }));

  const cdp = await timed(PROBE_MS, () => page.context().newCDPSession(page));
  const session = cdp.value;
  const metrics = session
    ? await timed(PROBE_MS, async () => {
        await session.send('Performance.enable');
        const { metrics: list } = await session.send('Performance.getMetrics');
        return Object.fromEntries(list.map((m) => [m.name, m.value]));
      })
    : { ms: 0, error: cdp.error };
  const mainThread = await timed(PROBE_MS, () =>
    page.evaluate(() => ({ scrollX, scrollY, visibility: document.visibilityState, focused: document.hasFocus() })),
  );
  const mainFrame = await timed(PROBE_MS, () =>
    page.evaluate(() => new Promise<number>((resolve) => requestAnimationFrame((t) => resolve(t)))),
  );
  const compositorFrame = session
    ? await timed(PROBE_MS, () => session.send('Page.captureScreenshot', { format: 'jpeg', quality: 30 }).then((r) => r.data.length))
    : { ms: 0, error: cdp.error };

  // Let the trace run on past the probes for a picture of the steady state
  await new Promise((resolve) => setTimeout(resolve, TRACE_MS));
  const trace = tracing.error ? { ms: 0, error: tracing.error } : await timed(PROBE_MS * 3, () => browser.stopTracing());
  await session?.detach().catch(() => undefined);

  const report = {
    url: page.url(),
    mainThread,
    mainFrame,
    compositorFrame,
    metrics,
    tracing: { started: tracing.error ?? 'ok', stopped: trace.error ?? 'ok' },
  };
  await testInfo.attach('browser-frames.json', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
  if (trace.value) await testInfo.attach('chromium-trace.json', { body: trace.value, contentType: 'application/json' });
}
