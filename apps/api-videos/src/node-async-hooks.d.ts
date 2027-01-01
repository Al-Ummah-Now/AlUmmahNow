/** The one class this Worker uses of it (nodejs_compat): @types/node would replace the Workers' own globals. */
declare module 'node:async_hooks' {
	export class AsyncLocalStorage<T> {
		run<R>(store: T, callback: () => R): R;
		getStore(): T | undefined;
	}
}
