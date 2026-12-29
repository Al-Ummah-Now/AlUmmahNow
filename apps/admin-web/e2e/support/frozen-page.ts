/**
 * A page that stopped answering (AUN-961): what it is running, and an end to it (Chromium only).
 *
 * Twice a page froze right after a click on a link in a list, on 2026-12-26 and 2026-12-29. No script, frame
 * or screenshot was answered any more, so browser-diagnostics.ts could read nothing, and the worker was ended
 * after its time limits. `frozen-page.json` says which it is next time:
 *
 * - `stacks` name the functions: a loop in our code or in a library. The same function in every sample is the loop.
 * - no stack, and the renderer's `cpuMs` rises: the browser itself is busy (layout, style, drawing).
 * - no stack and no CPU time: the page waits for another process; `threads` shows what each one does.
 *
 * A frozen page cannot turn its debugger on, so `watchPage` does that when the page opens.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { Browser, CDPSession, Page } from '@playwright/test';

const ANSWER_MS = 5000;
const STEP_MS = 3000;
const SAMPLES = 5;

interface CallFrame {
  functionName: string;
  url: string;
  location: { lineNumber: number; columnNumber?: number };
}
interface BrowserProcess {
  type: string;
  id: number;
  cpuTime: number;
}

/** The value, or undefined when it failed or took longer than `ms`. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise.catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Turns the page's debugger on, so that a freeze can be paused later. */
export async function watchPage(browser: Browser, page: Page): Promise<CDPSession | undefined> {
  if (browser.browserType().name() !== 'chromium') return undefined;
  const session = await within(STEP_MS, page.context().newCDPSession(page));
  if (session) await within(STEP_MS, session.send('Debugger.enable'));
  return session;
}

/** Whether the page runs a script at all. A closed page or browser is not frozen. */
export async function isFrozen(browser: Browser, page: Page): Promise<boolean> {
  const answered = await within(ANSWER_MS, page.evaluate(() => true));
  return !answered && !page.isClosed() && browser.isConnected();
}

const frameText = ({ functionName, url, location }: CallFrame) => `${functionName || '(anonymous)'} ${url.split('/').pop()}:${location.lineNumber + 1}:${(location.columnNumber ?? 0) + 1}`;

async function sampleStacks(session: CDPSession): Promise<string[][]> {
  const stacks: string[][] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const paused = new Promise<CallFrame[]>((resolve) => session.once('Debugger.paused', (event) => resolve(event.callFrames)));
    void session.send('Debugger.pause').catch(() => undefined);
    const frames = await within(STEP_MS, paused);
    if (!frames) break;
    stacks.push(frames.slice(0, 40).map(frameText));
    await within(STEP_MS, session.send('Debugger.resume'));
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return stacks;
}

/** Each thread of a process with its state (R runs, S sleeps, D waits for a disk) and CPU ticks (Linux). */
function threadsOf(pid: number): string[] {
  try {
    return readdirSync(`/proc/${pid}/task`).map((tid) => {
      const stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return `${stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'))} ${fields[0]} ${Number(fields[11]) + Number(fields[12])}`;
    });
  } catch {
    return [];
  }
}

/**
 * Reads what the frozen page is running, then ends its process: a frozen page never closes, and Playwright
 * would end the whole worker, whose `afterAll` clean-up is then skipped.
 */
export async function examineFrozenPage(browser: Browser, page: Page, session: CDPSession | undefined): Promise<object> {
  const root = await within(STEP_MS, browser.newBrowserCDPSession());
  const processes = async () => ((await within(STEP_MS, root?.send('SystemInfo.getProcessInfo') ?? Promise.resolve(undefined)))?.processInfo ?? []) as BrowserProcess[];
  const before = await processes();
  const stacks = session ? await sampleStacks(session) : [];
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const after = await processes();
  const report = {
    url: page.url(),
    stacks,
    processes: after.map(({ type, id, cpuTime }) => ({
      type,
      id,
      cpuMs: Math.round((cpuTime - (before.find((p) => p.id === id)?.cpuTime ?? cpuTime)) * 1000),
      threads: ['browser', 'renderer', 'GPU'].includes(type) ? threadsOf(id) : undefined,
    })),
  };
  for (const { type, id } of after) {
    if (type !== 'renderer') continue;
    try {
      process.kill(id, 'SIGKILL');
    } catch {
      // Already gone
    }
  }
  return report;
}
