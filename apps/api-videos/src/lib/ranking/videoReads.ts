// A single discovery request can span many rails. Bound bucket reads while keeping ranking order.
export async function mapVideoReads<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(16, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await read(items[index]);
		}
	}));
	return results;
}
