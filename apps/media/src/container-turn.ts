/**
 * One short job at a time in an object's container. The turn is over only when `close` has ended the container:
 * a job let in before that would find it still running, use it, and lose it half way ("Container crashed while
 * checking for ports", "The container is not running", production 2026-12-26).
 */
export class ContainerTurn {
	private taken = false;

	/** Null when another job has the turn. A failing `close` changes neither the result nor the next turn. */
	async run<T>(work: () => Promise<T>, close: () => Promise<void>): Promise<T | null> {
		if (this.taken) return null;
		this.taken = true;
		try {
			return await work();
		} finally {
			await close().catch(() => undefined);
			this.taken = false;
		}
	}
}
