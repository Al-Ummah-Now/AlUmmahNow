/**
 * Functions that a module calls in another one that itself needs the first. An import in both directions makes the
 * order in which modules load matter, and in the bundle a value used too early is silently undefined. So the higher
 * module puts its function here when it loads, and the lower one takes it from here when it needs it. src/index.ts
 * loads them all; a test that gets the error below imports the module it names.
 *
 * This file imports nothing but types. import() is no way out: docs/operations/page-speed.md, "The start of an instance".
 */
interface Late {
	/** routers/admin.router.ts */
	adminInternalRouter: typeof import('../routers/admin.router').default;
	/** lib/search/ownershipRebuild.ts */
	startOwnershipRebuild: typeof import('./search/ownershipRebuild').startOwnershipRebuild;
	/** lib/media/troubleshoot.ts */
	reportActionFailed: typeof import('./media/troubleshoot').reportActionFailed;
	/** lib/help/sync.ts */
	releaseHelpSyncLease: typeof import('./help/sync').releaseHelpSyncLease;
}

// tenant-safe: code only, the same for everyone
const loaded: Partial<Late> = {};

export function provide<K extends keyof Late>(name: K, value: Late[K]): void {
	loaded[name] = value;
}

export function late<K extends keyof Late>(name: K): Late[K] {
	const value = loaded[name];
	if (!value) throw new Error(`${name} is not loaded: import its module (src/lib/late.ts says which)`);
	return value as Late[K];
}
