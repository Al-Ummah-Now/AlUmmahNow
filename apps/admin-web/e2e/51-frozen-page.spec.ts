/** The diagnostic for a page that stops answering (support/frozen-page.ts), on a page frozen on purpose. */
import { expect, test } from './support/fixtures';
import { examineFrozenPage, isFrozen, watchPage } from './support/frozen-page';

test('FREEZE-01 a frozen page names the function it is stuck in, and still closes', async ({ page, browser, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, 'The debugger is Chromium’s; one project is enough');
  await page.setContent(`<button onclick="neverEnds()">Go</button>
    <script>
      function step(n) { let sum = 0; for (let i = 0; i < 1e6; i++) sum += i % n; return sum; }
      function neverEnds() { for (;;) step(7); }
    </script>`);
  const session = await watchPage(browser, page);
  expect(await isFrozen(browser, page)).toBe(false);

  await page.getByRole('button').click({ timeout: 2000 }).catch(() => undefined);
  expect(await isFrozen(browser, page)).toBe(true);
  const report = (await examineFrozenPage(browser, page, session)) as { stacks: string[][]; processes: { type: string; cpuMs: number }[] };
  expect(report.stacks.length).toBeGreaterThan(1);
  for (const stack of report.stacks) expect(stack.join('\n')).toContain('neverEnds');
  expect(report.processes.find((p) => p.type === 'renderer')?.cpuMs).toBeGreaterThan(200);

  const started = Date.now();
  await page.close();
  expect(Date.now() - started).toBeLessThan(5000);
});
