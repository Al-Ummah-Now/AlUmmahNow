/**
 * The transcoder's container image, named by what it is built from:
 *
 *   node --experimental-strip-types scripts/release/transcoder-image.ts --config wrangler.jsonc
 *
 * then `wrangler deploy -c wrangler.deploy.json` in apps/media (the file this writes).
 *
 * Why: `wrangler deploy` with a Dockerfile builds the image again on every release. The same files never
 * give the same digest twice (each build's layers carry new times), so Cloudflare saw a new image and
 * replaced every running transcoder, although nothing in it had changed (2026-12-27: three releases in a
 * day each stopped a two-hour encode). A deploy whose container configuration is unchanged starts no
 * rollout (developers.cloudflare.com/containers/platform-details/rollouts/).
 *
 * So the image's tag is a hash of its inputs. A tag the registry already holds is not built again, and
 * the deploy names that image's digest: the same inputs give the same configuration, to the character.
 * QA, stage and production share the repository, so production runs the bytes stage tested.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCfClient, type CfClient } from './cf-api.ts';
import { parseJsonc } from './jsonc.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const REGISTRY = 'registry.cloudflare.com';
export const REPOSITORY = 'al-ummah-now-media-transcoder';
/** The generated config, beside the one it comes from so its relative paths hold. Never committed. */
export const DEPLOY_CONFIG = 'wrangler.deploy.json';

/** Files the image is built from: the Dockerfile and every module it copies (`COPY *.mjs`). */
export function imageInputs(dir: string): string[] {
	return readdirSync(dir)
		.filter((f) => f === 'Dockerfile' || f.endsWith('.mjs'))
		.sort();
}

/** The tag of the image these inputs build. Names and lengths are hashed too, so no two sets of files collide. */
export function imageTag(dir: string): string {
	const hash = createHash('sha256');
	for (const file of imageInputs(dir)) {
		const body = readFileSync(join(dir, file));
		hash.update(`${file}\0${body.length}\0`).update(body);
	}
	return hash.digest('hex').slice(0, 32);
}

/** The Wrangler config with every container (each environment's too) on `image` in place of the Dockerfile. */
export function deployConfig(config: any, image: string): any {
	const pinned = (cfg: any) =>
		cfg.containers ? { ...cfg, containers: cfg.containers.map(({ image_build_context: _context, ...c }: any) => ({ ...c, image })) } : cfg;
	const out = pinned(config);
	if (out.env) out.env = Object.fromEntries(Object.entries(out.env).map(([name, cfg]) => [name, pinned(cfg)]));
	return out;
}

export interface Registry {
	/** The digest a tag names, or null when the registry has no such tag */
	digest(tag: string): Promise<string | null>;
	/** Builds the image and pushes it under the tag */
	buildAndPush(tag: string): Promise<void>;
}

/** The image reference for these inputs, built only when the registry does not hold them yet. */
export async function ensureImage(dir: string, accountId: string, registry: Registry): Promise<{ image: string; tag: string; built: boolean }> {
	const tag = imageTag(dir);
	let digest = await registry.digest(tag);
	const built = digest === null;
	if (built) {
		await registry.buildAndPush(tag);
		digest = await registry.digest(tag);
		if (!digest) throw new Error(`the registry has no ${REPOSITORY}:${tag} after pushing it`);
	}
	return { image: `${REGISTRY}/${accountId}/${REPOSITORY}@${digest}`, tag, built };
}

export function cloudflareRegistry(cf: CfClient, dir: string, fetcher: typeof fetch = fetch): Registry {
	return {
		async digest(tag) {
			const { password } = await cf.request<{ password: string }>('POST', `/containers/registries/${REGISTRY}/credentials`, {
				expiration_minutes: 5,
				permissions: ['pull'],
			});
			const res = await fetcher(`https://${REGISTRY}/v2/${cf.accountId}/${REPOSITORY}/manifests/${tag}`, {
				method: 'HEAD',
				headers: {
					Authorization: `Basic ${Buffer.from(`v1:${password}`).toString('base64')}`,
					Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
				},
			});
			if (res.status === 404) return null;
			const digest = res.headers.get('docker-content-digest');
			// Anything else is not "no such image": building again would roll the container out for nothing
			if (!res.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`reading ${REPOSITORY}:${tag} from the registry: HTTP ${res.status}`);
			return digest;
		},
		async buildAndPush(tag) {
			const run = spawnSync('pnpm', ['wrangler', 'containers', 'build', dir, '--tag', `${REPOSITORY}:${tag}`, '--push'], {
				cwd: join(ROOT, 'apps/media'),
				stdio: 'inherit',
			});
			if (run.status !== 0) throw new Error(`building the transcoder image failed (exit ${run.status ?? run.signal})`);
		},
	};
}

async function main(): Promise<void> {
	const at = process.argv.indexOf('--config');
	const source = at > 0 ? process.argv[at + 1] : undefined;
	if (!source || !/^wrangler[\w.]*\.jsonc$/.test(source)) throw new Error('usage: transcoder-image.ts --config <wrangler.jsonc | wrangler.qa.jsonc>');
	const media = join(ROOT, 'apps/media');
	const dir = join(media, 'container');
	const cf = createCfClient();
	const { image, tag, built } = await ensureImage(dir, cf.accountId, cloudflareRegistry(cf, dir));
	writeFileSync(join(media, DEPLOY_CONFIG), JSON.stringify(deployConfig(parseJsonc(readFileSync(join(media, source), 'utf8')), image), null, 2) + '\n');
	process.stdout.write(
		built
			? `Transcoder image ${tag}: built and pushed. The deploy replaces the transcoder's containers.\n`
			: `Transcoder image ${tag}: already in the registry, not built. A Worker already on it keeps its running transcodes.\n`
	);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error) => {
		process.stderr.write(`transcoder-image failed: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
