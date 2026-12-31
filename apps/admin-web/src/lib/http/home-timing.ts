/** The website's temporary QA timing of Home; the admin site has none (worker.ts is the same file in both apps). */
export const withHomeTiming = (_request: Request, _env: unknown, run: () => Promise<Response>): Promise<Response> => run();
