import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareRegistry, deployConfig, ensureImage, imageInputs, imageTag, type Registry } from '../transcoder-image.ts';
import { parseJsonc } from '../jsonc.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CONTAINER = join(ROOT, 'apps/media/container');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

/** A checkout's container folder of its own, as each release run has. */
function checkout(t: { after(fn: () => void): void }): string {
	const dir = mkdtempSync(join(tmpdir(), 'transcoder-image-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	cpSync(CONTAINER, dir, { recursive: true });
	return dir;
}

/** A registry as Cloudflare's: every build gives a new digest, whatever it was built from. */
function registry(): Registry & { builds: number } {
	const tags = new Map<string, string>();
	return {
		builds: 0,
		async digest(tag) {
			return tags.get(tag) ?? null;
		},
		async buildAndPush(tag) {
			this.builds++;
			tags.set(tag, `sha256:${String(this.builds).padStart(64, '0')}`);
		},
	};
}

test('two releases with the same container files deploy the same configuration, built once', async (t) => {
	const reg = registry();
	const [a, b] = [checkout(t), checkout(t)];
	utimesSync(join(b, 'server.mjs'), new Date(0), new Date(0));
	const first = await ensureImage(a, 'acct', reg);
	const second = await ensureImage(b, 'acct', reg);
	assert.equal(reg.builds, 1);
	assert.deepEqual([first.built, second.built], [true, false]);
	const config = parseJsonc(read('apps/media/wrangler.jsonc'));
	assert.equal(JSON.stringify(deployConfig(config, first.image)), JSON.stringify(deployConfig(config, second.image)));
});

test('a changed module, a new one or a changed Dockerfile is a new image', async (t) => {
	const before = imageTag(CONTAINER);
	for (const [file, body] of [['ladder.mjs', 'export {};'], ['added.mjs', 'export {};'], ['Dockerfile', 'FROM scratch']] as const) {
		const dir = checkout(t);
		writeFileSync(join(dir, file), body);
		assert.notEqual(imageTag(dir), before, file);
	}
	const dir = checkout(t);
	writeFileSync(join(dir, 'notes.md'), 'not in the image');
	assert.equal(imageTag(dir), before);
});

test('the hash covers all the Dockerfile copies, and the base is pinned', () => {
	const docker = readFileSync(join(CONTAINER, 'Dockerfile'), 'utf8');
	assert.deepEqual(docker.split('\n').filter((l) => /^(COPY|ADD) /.test(l)), ['COPY *.mjs ./']);
	assert.ok(imageInputs(CONTAINER).includes('server.mjs'));
	for (const from of docker.match(/^FROM .*/gm)!) assert.match(from, /@sha256:[0-9a-f]{64}$/);
});

test('every environment of both configs deploys the image, never the Dockerfile', () => {
	for (const file of ['wrangler.jsonc', 'wrangler.qa.jsonc']) {
		const source = parseJsonc(read(`apps/media/${file}`)) as any;
		const out = deployConfig(source, 'registry.cloudflare.com/acct/x@sha256:1');
		for (const [was, cfg] of [[source, out], ...Object.keys(source.env ?? {}).map((e) => [source.env[e], out.env[e]])]) {
			const { image_build_context: _context, ...container } = was.containers[0];
			assert.deepEqual(cfg.containers, [{ ...container, image: 'registry.cloudflare.com/acct/x@sha256:1' }]);
			assert.deepEqual({ ...cfg, containers: 0, env: 0 }, { ...was, containers: 0, env: 0 });
		}
	}
});

test('the registry: 404 is "not there", any other failure stops the deploy instead of building again', async () => {
	const digest = `sha256:${'a'.repeat(64)}`;
	const seen: string[] = [];
	const cf = { accountId: 'acct', request: async (method: string, path: string) => (seen.push(`${method} ${path}`), { password: 'p' }) } as any;
	const answering = (res: Response) =>
		cloudflareRegistry(cf, CONTAINER, (async (url: string, init: RequestInit) => {
			seen.push(`${init.method} ${url}`);
			return res;
		}) as any);
	assert.equal(await answering(new Response(null, { status: 200, headers: { 'docker-content-digest': digest } })).digest('t'), digest);
	assert.deepEqual(seen, ['POST /containers/registries/registry.cloudflare.com/credentials', 'HEAD https://registry.cloudflare.com/v2/acct/al-ummah-now-media-transcoder/manifests/t']);
	assert.equal(await answering(new Response(null, { status: 404 })).digest('t'), null);
	await assert.rejects(answering(new Response(null, { status: 503 })).digest('t'), /HTTP 503/);
	await assert.rejects(answering(new Response(null, { status: 200 })).digest('t'));
});

test('every media deploy in the QA and release workflows takes the prepared image', () => {
	let deploys = 0;
	for (const file of ['release.yml', 'deploy.yml']) {
		const lines = read(`.github/workflows/${file}`).split('\n');
		lines.forEach((line, i) => {
			if (line.trim() !== 'cd apps/media' || !lines.slice(i, i + 3).some((l) => l.includes('wrangler deploy'))) return;
			deploys++;
			assert.match(lines[i + 1]!, /scripts\/release\/transcoder-image\.ts --config wrangler/);
			assert.match(lines[i + 2]!, /wrangler deploy (-c|--config) wrangler\.deploy\.json/);
		});
	}
	assert.equal(deploys, 3);
});
