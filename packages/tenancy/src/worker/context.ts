/** The tenant whose request, message, schedule or object is running. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TenantId } from '../types.ts';

const running = new AsyncLocalStorage<TenantId>();

/** Set by the entry points (entry.ts, objects.ts) around everything they run. */
export const runWithTenant = <T>(tenantId: TenantId, fn: () => T): T => running.run(tenantId, fn);

/** Null outside an entry point (module load, unit tests of a function). */
export const currentTenantId = (): TenantId | null => running.getStore() ?? null;

/** For packages that can't depend on this one: the per-tenant caches of shared-types, and the logger. */
(globalThis as { [key: symbol]: unknown })[Symbol.for('aun.currentTenant')] = currentTenantId;
