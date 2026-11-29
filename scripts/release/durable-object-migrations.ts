import type { CfClient } from './cf-api.ts';

export interface DurableObjectMigration {
	tag: string;
	[operation: string]: unknown;
}

/** Only the unapplied suffix matters. An unknown live tag can mean a stale release. */
export function pendingMigrationTag(worker: string, migrations: DurableObjectMigration[], applied: string | null): string | null {
	const tags = migrations.map(({ tag }) => tag);
	if (tags.some((tag) => typeof tag !== 'string' || !tag.trim()) || new Set(tags).size !== tags.length) {
		throw new Error(`${worker}: invalid or duplicate Durable Object migration tags`);
	}
	const appliedIndex = applied === null ? -1 : tags.indexOf(applied);
	if (applied !== null && appliedIndex === -1) {
		throw new Error(`${worker}: live Durable Object migration tag ${applied} is not in the release config`);
	}
	const pending = migrations.slice(appliedIndex + 1);
	for (const migration of pending) {
		if (Object.keys(migration).some((key) => !['tag', 'new_classes', 'new_sqlite_classes'].includes(key))) {
			throw new Error(`${worker}: Durable Object migration ${migration.tag} violates the expand-only release policy`);
		}
	}
	return pending.at(-1)?.tag ?? null;
}

interface MigrationMetadata {
	migration_tag?: string | null;
}

/** Same script metadata Wrangler uses, scoped to one Worker in the shared account. */
export async function readAppliedMigrationTag(cf: CfClient, worker: string): Promise<string | null> {
	const service = await cf.request<{ default_environment: { script: MigrationMetadata } }>(
		'GET', `/workers/services/${encodeURIComponent(worker)}`,
	);
	return service.default_environment.script.migration_tag ?? null;
}

export async function readVersionMigrationTag(cf: CfClient, worker: string, version: string): Promise<string | null> {
	const data = await cf.request<{ resources: { script_runtime?: MigrationMetadata } }>(
		'GET', `/workers/scripts/${encodeURIComponent(worker)}/versions/${encodeURIComponent(version)}`,
	);
	return data.resources.script_runtime?.migration_tag ?? null;
}
