/**
 * Runs a check with a fetch whose unread answers are cancelled when the check ends.
 *
 * A check often needs only the status or a header. An answer left unread keeps its connection, and
 * with it the process: undici holds about 64 KB of it and the socket keeps waiting for the rest to be
 * read, until the server closes the idle connection (v2026.12.30.3: the thumbnail check passed after
 * 16 seconds and its process ended 6.5 minutes later).
 */
export async function withClosedBodies<T>(fetchImpl: typeof fetch, run: (fetch: typeof globalThis.fetch) => Promise<T>): Promise<T> {
	const answers: Response[] = [];
	try {
		return await run(async (input, init) => {
			const res = await fetchImpl(input, init);
			answers.push(res);
			return res;
		});
	} finally {
		await Promise.all(answers.map((res) => (res.bodyUsed ? undefined : res.body?.cancel().catch(() => {}))));
	}
}
